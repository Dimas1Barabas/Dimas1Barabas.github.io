import {
  Body,
  Controller,
  Get,
  HttpCode,
  MessageEvent,
  Param,
  Post,
  Query,
  Req,
  Sse,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { interval, merge, map, Observable } from 'rxjs';
import { AuthUser } from '../auth/auth-user';
import { Public } from '../auth/public.decorator';
import { Roles } from '../auth/roles.decorator';
import { FeatureFlag } from '../flags/feature-flag.decorator';
import { FeatureFlagGuard } from '../flags/feature-flag.guard';
import { RateLimited } from '../ratelimiter/rate-limited.decorator';
import { RateLimitGuard } from '../ratelimiter/rate-limit.guard';
import { BookingDto } from './booking.entity';
import { BookingStream } from './booking-stream';
import { BookingsService } from './bookings.service';
import { CheckoutDto } from './dto/checkout.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import { PayBookingDto } from './dto/pay-booking.dto';
import { RefundSeatsDto } from './dto/refund-seats.dto';
import { TransferBookingDto } from './dto/transfer-booking.dto';
import { ReseatBookingDto } from './dto/reseat-booking.dto';
import { ExtendBookingDto } from './dto/extend-booking.dto';
import { VerifyTicketDto } from './dto/verify-ticket.dto';
import { TicketDto, TicketVerifyResultDto } from './ticket.logic';
import { BookingRefundDto } from './booking-refund.entity';
import { BookingTransferDto } from './booking-transfer.entity';
import { BookingReseatDto } from './booking-reseat.entity';
import { BookingExtendDto } from './booking-extend.entity';

/** период heartbeat-событий: держит соединие живым через прокси */
const PING_MS = 25_000;

@ApiTags('bookings')
@Controller('bookings')
export class BookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly bus: BookingStream,
  ) {}

  /** мгновенный чекаут — новый поток за флагом: вне раскатки маршрут скрыт */
  @Post('checkout')
  @HttpCode(201)
  @UseGuards(RateLimitGuard, FeatureFlagGuard)
  @RateLimited('bookings.create')
  @FeatureFlag('checkout.new_flow')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Мгновенный чекаут: бронь + оплата одним вызовом (новый поток)',
    description:
      'Первый маршрут за тумблером «Суфлёра» (флаг checkout.new_flow): ' +
      'композиция тех же create/pay — места бронируются и оплата ' +
      'запускается одним запросом, статус ответа PENDING, вердикт придёт ' +
      'по SSE-стриму. Промокод и бонусы — поля оплаты, семантика та же. ' +
      'Вне раскатки (флаг выключен/убит/сущность вне процента) маршрут ' +
      'отвечает 403 featureDisabled, как будто его нет — старый поток ' +
      'из двух запросов не затронут.',
  })
  @ApiCreatedResponse({ type: BookingDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Сеанс не найден' })
  @ApiConflictResponse({
    description:
      'Места заняты (seatsTaken) либо оплата отказала: промокод ' +
      'исчерпан (promoExhausted), бонусы (bonusOverLimit / ' +
      'bonusInsufficient) — бронь при отказе оплаты остаётся в ' +
      'PENDING_PAYMENT',
  })
  @ApiForbiddenResponse({
    description:
      'Флаг выключен или сущность вне раскатки — код featureDisabled, ' +
      'имя флага и причина в теле',
  })
  @ApiTooManyRequestsResponse({
    description: 'Лимит броней в минуту исчерпан (корзина bookings.create)',
  })
  checkout(@Body() dto: CheckoutDto, @Req() req: { user: AuthUser }) {
    return this.bookings.checkout(dto, req.user);
  }

  /** покупает билет тот, кто предъявил токен: имя и владелец — из JWT */
  @Post()
  @HttpCode(201)
  @UseGuards(RateLimitGuard)
  @RateLimited('bookings.create')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Создать бронь (резерв мест)',
    description:
      'Бронь рождается в PENDING_PAYMENT с дедлайном оплаты `expires_at` ' +
      '(окно задаёт PAYMENT_TIMEOUT_MS). Места занимаются той же транзакцией; ' +
      'гонку за место решает uq(session_id, seat) — проигравший получает 409 ' +
      'с списком занятых мест (`seatsTaken`).',
  })
  @ApiCreatedResponse({ type: BookingDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Сеанс не найден' })
  @ApiConflictResponse({ description: 'Места уже заняты — код seatsTaken, список в теле' })
  @ApiTooManyRequestsResponse({
    description:
      'Лимит броней в минуту исчерпан — код rateLimited, ждать `retryAfterSec` ' +
      '(заголовок Retry-After)',
  })
  create(@Body() dto: CreateBookingDto, @Req() req: { user: AuthUser }) {
    return this.bookings.create(dto, req.user);
  }

  /** оплата брони: запускает проведение платежа Go-воркером */
  @Post(':id/pay')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Оплатить бронь (промокод, бонусы, гифт-сертификат)',
    description:
      'Условный UPDATE переводит PENDING_PAYMENT → PENDING и публикует ' +
      'booking.created воркеру. Гонку с таймаутом резерва и двойным кликом ' +
      'решает БД — проигравший получает 409. Промокод из тела активируется ' +
      'той же транзакцией: атомарный инкремент used_count при запасе и ' +
      'живом сроке, скидка уходит в total_rub (воркер списывает уже её). ' +
      'Проигравший в гонке за последний код получает 409 promoExhausted, ' +
      'бронь остаётся в PENDING_PAYMENT. Бонусы (`useBonuses`, 1 бонус = ' +
      '1 ₽) списываются там же, сразу после промокода: не больше половины ' +
      'чека со скидкой и не больше баланса — иначе 409 bonusOverLimit / ' +
      'bonusInsufficient, транзакция откатывается целиком. Гифт-сертификат ' +
      '(`giftCode`) — последним, деньгами: закрывает хвост чека частично ' +
      'или целиком; отказ 404 giftNotFound / 409 giftNotYours / 410 ' +
      'giftExpired / 409 giftExhausted. Вердикт (CONFIRMED/FAILED) придёт ' +
      'по SSE-стриму.',
  })
  @ApiOkResponse({ type: BookingDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiConflictResponse({
    description:
      'Бронь уже оплачена/истекла/отменена (status), промокод исчерпан ' +
      '(promoExhausted), бонусы не подошли (bonusOverLimit / ' +
      'bonusInsufficient / bonusUnavailable) или сертификат не списался ' +
      '(giftNotFound / giftNotYours / giftExpired / giftExhausted)',
  })
  pay(
    @Param('id') id: string,
    @Body() dto: PayBookingDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.bookings.pay(
      id,
      req.user,
      dto.promoCode,
      dto.useBonuses,
      dto.giftCode,
    );
  }

  /** сдача части мест подтверждённой брони — деньги вернёт «банк» (воркер) */
  @Post(':id/refund')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Сдать часть мест брони',
    description:
      'Частичный возврат подтверждённой брони (этап 42): деньги, бонусы, ' +
      'гифт-сертификат и кэшбэк возвращаются пропорционально сдаваемым ' +
      'местам — пропорция floor, копейка остаётся кино, а хвост добирает ' +
      'полная отмена. Запрос рождает строку booking_refunds (PENDING) и ' +
      'событие booking.partial_refund воркеру; вердикт придёт по SSE-стриму: ' +
      'успех худит бронь (места уходят, суммы уменьшаются, QR сданных ' +
      'мест гаснет с причиной seatRefunded), отказ оставляет бронь целой — ' +
      'сдать можно заново. Сдать все места нельзя (refundAllSeats) — это ' +
      'полная отмена; у разделённой брони сдаётся доля целиком (splitBooking); ' +
      'пока предыдущая сдача в полёте — refundInProgress.',
  })
  @ApiOkResponse({ type: BookingRefundDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  @ApiBadRequestResponse({ description: 'Сдача всех мест — refundAllSeats' })
  @ApiConflictResponse({
    description:
      'Бронь не подтверждена (bookingNotConfirmed), доли «Скинулись» ' +
      '(splitBooking), места брони не принадлежат (unknownSeats), предыдущая ' +
      'сдача ещё в полёте (refundInProgress)',
  })
  refundSeats(
    @Param('id') id: string,
    @Body() dto: RefundSeatsDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.bookings.refundSeats(id, req.user, dto.seats);
  }

  /** история сдач брони: строки со статусами и суммами возвратов */
  @Get(':id/refunds')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'История сдач мест брони',
    description:
      'Строки booking_refunds брони, свежие сверху: места, расклад денег ' +
      '(карта/бонусы/гифт/кэшбэк) и вердикт воркера. Только владелец.',
  })
  @ApiOkResponse({ type: [BookingRefundDto] })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  refunds(@Param('id') id: string, @Req() req: { user: AuthUser }) {
    return this.bookings.refundHistory(id, req.user);
  }

  /** перенос брони на другой сеанс — дельту проводит «банк» (воркер) */
  @Post(':id/transfer')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Перенести бронь на другой сеанс',
    description:
      'Перенос подтверждённой брони на другой сеанс того же фильма ' +
      '(этап 43): места сохраняются, цена целевого сеанса — у Тарификатора ' +
      '(с уровнем «Киномана» владельца). Дельта чека раскладывается планом: ' +
      'подорожание — доплата «картой», подешевение — возврат пропорционально ' +
      'источникам (промокод на новый чек не переносится). Запрос рождает ' +
      'строку booking_transfers (PENDING) и событие booking.transfer_requested ' +
      'воркеру; вердикт придёт по SSE-стриму: успех переключает бронь на ' +
      'целевой сеанс (QR перечитаются), отказ оставляет на исходном. Окно ' +
      'правил: до исходного сеанса не меньше TRANSFER_MIN_HOURS_BEFORE ' +
      'часов (по умолчанию 2), целевой сеанс в будущем и не совпадает ' +
      'с текущим; места должны быть свободны на целевом (seatsTaken); ' +
      'у сплит-брони и при активной сдаче/переносе — отказ (splitBooking / ' +
      'refundInProgress / transferInProgress).',
  })
  @ApiOkResponse({ type: BookingTransferDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь или целевой сеанс не найден' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  @ApiBadRequestResponse({
    description:
      'Тот же сеанс (sameSession) или другой фильм (differentMovie)',
  })
  @ApiConflictResponse({
    description:
      'Бронь не подтверждена (bookingNotConfirmed), доли «Скинулись» ' +
      '(splitBooking), окно закрыто (windowClosed), целевой сеанс прошёл ' +
      '(targetInPast), места заняты (seatsTaken), сдача или перенос ' +
      'в полёте (refundInProgress / transferInProgress)',
  })
  transfer(
    @Param('id') id: string,
    @Body() dto: TransferBookingDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.bookings.transferSession(id, req.user, dto.sessionId);
  }

  /** история переносов брони: строки со статусами и раскладкой дельт */
  @Get(':id/transfers')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'История переносов брони',
    description:
      'Строки booking_transfers брони, свежие сверху: сеансы откуда/куда, ' +
      'места, раскладка дельты цены и вердикт воркера. Только владелец.',
  })
  @ApiOkResponse({ type: [BookingTransferDto] })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  transfers(@Param('id') id: string, @Req() req: { user: AuthUser }) {
    return this.bookings.transferHistory(id, req.user);
  }

  /** пересадка в рамках сеанса — без денег, вердикт только подтверждает */
  @Post(':id/reseat')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Пересесть на другие места своего сеанса',
    description:
      'Пересадка подтверждённой брони (этап 45): места меняются в рамках ' +
      'ТОГО ЖЕ сеанса, чек не трогается — цена места в сеансе едина, ' +
      'пересадка безденежна. Свои места в новом составе можно оставлять ' +
      '(частичное пересечение), новых мест — ровно столько же, сколько ' +
      'держит бронь. Запрос рождает строку booking_reseats (PENDING) и ' +
      'событие booking.reseat_requested воркеру; вердикт придёт по ' +
      'SSE-стриму: успех переключает занятость (QR перечитываются, ' +
      'старые гаснут с причиной seatReseated), отказ — только гонка ' +
      '«место успели занять» — оставляет прежние места. Окно правил: ' +
      'до сеанса не меньше RESEAT_MIN_HOURS_BEFORE часов (по умолчанию 2); ' +
      'у сплит-брони и при активной сдаче/переносе/пересадке — отказ ' +
      '(splitBooking / refundInProgress / transferInProgress / ' +
      'reseatInProgress).',
  })
  @ApiOkResponse({ type: BookingReseatDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  @ApiBadRequestResponse({
    description:
      'Кодов нет в зале (invalidSeats), другой размер состава ' +
      '(badSeatCount) или набор совпал с текущим (sameSeats)',
  })
  @ApiConflictResponse({
    description:
      'Бронь не подтверждена (bookingNotConfirmed), доли «Скинулись» ' +
      '(splitBooking), окно закрыто (windowClosed), места заняты ' +
      '(seatsTaken), сдача/перенос/пересадка в полёте (refundInProgress / ' +
      'transferInProgress / reseatInProgress)',
  })
  reseat(
    @Param('id') id: string,
    @Body() dto: ReseatBookingDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.bookings.reseatSeats(id, req.user, dto.seats);
  }

  /** история пересадок брони: строки со старым/новым составом мест */
  @Get(':id/reseats')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'История пересадок брони',
    description:
      'Строки booking_reseats брони, свежие сверху: сеанс-рамка, состав ' +
      'мест откуда/куда и вердикт воркера. Только владелец.',
  })
  @ApiOkResponse({ type: [BookingReseatDto] })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  reseats(@Param('id') id: string, @Req() req: { user: AuthUser }) {
    return this.bookings.reseatHistory(id, req.user);
  }

  /** дополнение брони местами того же сеанса — доплату проводит «банк» */
  @Post(':id/extend')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Добавить места к брони того же сеанса',
    description:
      'Дополнение подтверждённой брони (этап 47): новые места того же ' +
      'сеанса добавляются к составу, чек растёт на доплату — цену места ' +
      '(Тарификатор, с уровнем «Киномана» владельца) × добавляемые ' +
      'места, списывается «картой». Запрос рождает строку ' +
      'booking_extends (PENDING) и событие booking.extend_requested ' +
      'воркеру; вердикт придёт по SSE-стриму: успех добавляет места ' +
      '(занятость, чек и QR), отказ «банка» или гонка «место успели ' +
      'занять» оставляет прежний состав — дополнить можно заново. Окно ' +
      'правил: до сеанса не меньше EXTEND_MIN_HOURS_BEFORE часов ' +
      '(по умолчанию 2); свои места добавить нельзя (ownSeats), у ' +
      'сплит-брони и при активной сдаче/переносе/пересадке/дополнении — ' +
      'отказ (splitBooking / refundInProgress / transferInProgress / ' +
      'reseatInProgress / extendInProgress).',
  })
  @ApiOkResponse({ type: BookingExtendDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  @ApiBadRequestResponse({
    description:
      'Кодов нет в зале (invalidSeats), пустой набор (noNewSeats) ' +
      'или места уже в брони (ownSeats)',
  })
  @ApiConflictResponse({
    description:
      'Бронь не подтверждена (bookingNotConfirmed), доли «Скинулись» ' +
      '(splitBooking), окно закрыто (windowClosed), Тарификатор молчит ' +
      '(badPrice), места заняты (seatsTaken), сдача/перенос/пересадка/' +
      'дополнение в полёте (refundInProgress / transferInProgress / ' +
      'reseatInProgress / extendInProgress)',
  })
  extend(
    @Param('id') id: string,
    @Body() dto: ExtendBookingDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.bookings.extendSeats(id, req.user, dto.seats);
  }

  /** история дополнений брони: строки с составами и доплатой */
  @Get(':id/extends')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'История дополнений брони',
    description:
      'Строки booking_extends брони, свежие сверху: сеанс-рамка, ' +
      'добавленные места, доплата «картой» и вердикт воркера. ' +
      'Только владелец.',
  })
  @ApiOkResponse({ type: [BookingExtendDto] })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  extends(@Param('id') id: string, @Req() req: { user: AuthUser }) {
    return this.bookings.extendHistory(id, req.user);
  }

  /** запуск компенсирующей саги: возврат платежа через Go-воркера */
  @Post(':id/cancel')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Отменить бронь',
    description:
      'Неоплаченная (PENDING_PAYMENT) гасится сразу в CANCELLED, места ' +
      'свободны мгновенно. Подтверждённая запускает сагу возврата: ' +
      'CANCELLING → вердикт воркера; при отказе «банка» бронь откатывается ' +
      'в CONFIRMED, места остаются за клиентом.',
  })
  @ApiOkResponse({ type: BookingDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiConflictResponse({ description: 'Бронь не в отменяемом статусе (решает условный UPDATE)' })
  cancel(@Param('id') id: string, @Req() req: { user: AuthUser }) {
    return this.bookings.cancel(id, req.user);
  }

  /** билеты CONFIRMED-брони: по одному на место, с подписью для QR-кода */
  @Get(':id/tickets')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Билеты брони (по одному на место)',
    description:
      'Билет — производная брони, а не отдельная сущность: выдаётся ' +
      'только по CONFIRMED и умирает вместе с бронью. Подпись HMAC-SHA256 ' +
      'детерминирована (бронь + место + сеанс), поэтому пересчитывается ' +
      'на каждый запрос и переживает рестарты API. QR-строку ' +
      '`CINE1|bookingId|seat|epoch|sig` фронт собирает из этих полей сам.',
  })
  @ApiOkResponse({ type: [TicketDto] })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  @ApiConflictResponse({
    description: 'Бронь не подтверждена — код bookingNotConfirmed',
  })
  tickets(@Param('id') id: string, @Req() req: { user: AuthUser }) {
    return this.bookings.tickets(id, req.user);
  }

  /** сканер на входе в зал: контролёр предъявляет QR-строку билета */
  @Post('tickets/verify')
  @HttpCode(200)
  @Roles('admin')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Проверить QR-билета (сканер на входе)',
    description:
      'Вердикт, а не ошибка: 200 всегда, валидность — в `valid`, причина ' +
      'отказа — в `reason` (подделка подписи, бронь не подтверждена, ' +
      'чужое место, место сдано частичным возвратом — seatRefunded, ' +
      'сеанс уже прошёл). Контролёру нужен экран, а не 4xx.',
  })
  @ApiOkResponse({ type: TicketVerifyResultDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiForbiddenResponse({ description: 'Нужна роль admin' })
  verify(@Body() dto: VerifyTicketDto) {
    return this.bookings.verifyTicket(dto.payload);
  }

  /**
   * Server-Sent Events: каждому подключённому клиенту прилетает событие
   * «booking» с изменённой бронью и статистикой — без опроса.
   * «ping» — heartbeat, браузеры его молча игнорируют.
   *
   * @Public: EventSource не умеет заголовок Authorization — токен пришлось
   * бы передавать в query; стрим витринный (демо-табло), открываем без него.
   */
  @Public()
  @Sse('stream')
  @ApiOperation({
    summary: 'SSE-стрим броней (демо-табло)',
    description:
      'text/event-stream: событие `booking` с каждой мутацией брони, ' +
      '`waitlist` — «место освободилось» голове листа ожидания, ' +
      '`reminder` — «скоро сеанс» по подтверждённой брони ' +
      '(клиент матчит payload.userId по себе), heartbeat `ping` каждые 25 c. ' +
      'try-it-out здесь не покажет поток — смотрите вкладку Network или `curl -N`.',
  })
  stream(): Observable<MessageEvent> {
    return merge(
      this.bus.events$.pipe(
        map((payload) => ({ type: 'booking', data: payload })),
      ),
      this.bus.waitlist$.pipe(
        map((payload) => ({ type: 'waitlist', data: payload })),
      ),
      this.bus.reminder$.pipe(
        map((payload) => ({ type: 'reminder', data: payload })),
      ),
      interval(PING_MS).pipe(map(() => ({ type: 'ping', data: '' }))),
    );
  }

  /** личный кабинет: свои брони по JWT (не публично — владелец из токена) */
  @Get('my')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Мои билеты', description: 'Брони владельца из JWT, свежие сверху; фильтрация в БД' })
  @ApiOkResponse({ type: [BookingDto] })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  my(@Req() req: { user: AuthUser }) {
    return this.bookings.my(req.user);
  }

  /** демо-табло: последние брони и статистика открыты всем */
  @Public()
  @Get()
  @ApiOperation({ summary: 'Последние брони (демо-табло)' })
  @ApiQuery({ name: 'limit', required: false, example: 30, description: '1..100, дефолт 30' })
  @ApiOkResponse({ type: [BookingDto] })
  list(@Query('limit') limit?: string) {
    const parsed = limit ? Number.parseInt(limit, 10) : 30;
    const safe = Number.isFinite(parsed)
      ? Math.min(Math.max(parsed, 1), 100)
      : 30;
    return this.bookings.list(safe);
  }

  @Public()
  @Get('stats')
  @ApiOperation({ summary: 'Статистика броней', description: 'Счётчики по статусам статусной машины' })
  stats() {
    return this.bookings.stats();
  }
}

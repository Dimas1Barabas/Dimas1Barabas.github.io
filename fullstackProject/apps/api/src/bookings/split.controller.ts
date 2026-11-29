import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AuthUser } from '../auth/auth-user';
import { Public } from '../auth/public.decorator';
import { BookingShareDto } from './booking-share.entity';
import {
  CreateSharesDto,
  SharePreviewDto,
  SplitCreatedDto,
} from './dto/split.dto';
import { TicketDto } from './ticket.logic';
import { SplitService } from './split.service';

/**
 * «Скинулись» (этап 41): раздельная оплата одной брони по местам.
 *
 * Маршруты доли (`/shares/:code`) публичны осознанно: код-приглашение
 * и есть полномочие, как приглашение в группу «Идём вместе» — платить
 * свою долю может гость без регистрации.
 */
@ApiTags('shares')
@Controller()
export class SplitController {
  constructor(private readonly split: SplitService) {}

  /** поделить свою бронь: доли с кодами-приглашениями */
  @Post('bookings/:bookingId/shares')
  @HttpCode(201)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Поделить бронь на доли («Скинулись»)',
    description:
      'Бронь в PENDING_PAYMENT делится на 2–8 долей: каждая — свои места ' +
      'и свой плательщик, сумма = цена места × количество (суммы долей ' +
      'равны чеку). Ответ несёт коды-приглашения — ссылка ' +
      '`/#/split/<код>` платит долю без регистрации. Обычная оплата такой ' +
      'брони закрывается (409 splitBooking): чек собирают доли. Промокоды, ' +
      'бонусы и гифты с долями не смешиваются. Когда оплачены все доли, ' +
      'бронь уходит в проведение обычным путём — вердикт придёт по SSE.',
  })
  @ApiCreatedResponse({ type: SplitCreatedDto })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  @ApiConflictResponse({
    description:
      'Бронь не ждёт оплаты (bookingNotPayable), уже разделена ' +
      '(splitExists), на ревью антифрода (fraudReview) или доли не ' +
      'покрывают места брони ровно один раз (splitSeatsMismatch)',
  })
  createShares(
    @Param('bookingId') bookingId: string,
    @Body() dto: CreateSharesDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.split.createShares(bookingId, req.user, dto);
  }

  /** панель долей экрана оплаты: статусы и коды, только владельцу */
  @Get('bookings/:bookingId/shares')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Доли брони (панель «Скинулись»)',
    description: 'Доли с кодами-приглашениями и статусами оплаты, свежими по дате создания',
  })
  @ApiOkResponse({ type: [BookingShareDto] })
  @ApiUnauthorizedResponse({ description: 'Нет JWT' })
  @ApiNotFoundResponse({ description: 'Бронь не найдена' })
  @ApiForbiddenResponse({ description: 'Чужая бронь' })
  listShares(
    @Param('bookingId') bookingId: string,
    @Req() req: { user: AuthUser },
  ) {
    return this.split.listShares(bookingId, req.user);
  }

  /** превью доли по коду — страница плательщика */
  @Public()
  @Get('shares/:code')
  @ApiOperation({
    summary: 'Превью доли по коду-приглашению',
    description:
      'Контекст брони (фильм, сеанс, зал, дедлайн окна), места и сумма ' +
      'доли, имя плательщика, статус и прогресс оплаты остальных долей. ' +
      'Код — публичное полномочие: страница плательщика живёт без регистрации.',
  })
  @ApiOkResponse({ type: SharePreviewDto })
  @ApiNotFoundResponse({ description: 'Доля не найдена' })
  preview(@Param('code') code: string) {
    return this.split.previewByCode(code);
  }

  /** оплатить долю по коду: гость проходит, код и есть полномочие */
  @Public()
  @Post('shares/:code/pay')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Оплатить долю по коду-приглашению',
    description:
      'Условный UPDATE переключает долю WAITING → PAID; двойной клик ' +
      'получает 409 shareAlreadyPaid. Последняя оплаченная доля той же ' +
      'транзакцией переводит бронь PENDING_PAYMENT → PENDING и кладёт ' +
      'booking.created в outbox — воркер про доли не знает. Статусы ' +
      'приезжают SSE-кадрами брони; билеты мест доли — /shares/:code/tickets.',
  })
  @ApiOkResponse({ type: SharePreviewDto })
  @ApiNotFoundResponse({ description: 'Доля не найдена' })
  @ApiConflictResponse({
    description:
      'Доля уже оплачена (shareAlreadyPaid) или закрыта (shareClosed), ' +
      'окно оплаты брони истекло (bookingNotPayable)',
  })
  pay(@Param('code') code: string) {
    return this.split.payShare(code);
  }

  /** билеты мест доли: QR плательщика после подтверждения брони */
  @Public()
  @Get('shares/:code/tickets')
  @ApiOperation({
    summary: 'Билеты мест доли (QR плательщика)',
    description:
      'По одному билету на место доли с той же подписью, что у владельца ' +
      'брони. Выдаются только по CONFIRMED — до вердикта 409 bookingNotConfirmed.',
  })
  @ApiOkResponse({ type: [TicketDto] })
  @ApiNotFoundResponse({ description: 'Доля не найдена' })
  @ApiConflictResponse({
    description: 'Бронь не подтверждена — код bookingNotConfirmed',
  })
  tickets(@Param('code') code: string) {
    return this.split.ticketsByCode(code);
  }
}

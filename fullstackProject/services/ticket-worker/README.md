# ticket-worker — микросервис на Go

Обрабатывает брони из RabbitMQ и возвращает результат обратно в API.

```
NestJS API ──booking.created──▶ [cinema exchange] ──▶ worker.booking.created ──▶ ticket-worker (Go)
                                                                                        │
NestJS API ◀──booking.processed── [cinema exchange] ◀──────────────────────────────────┘

NestJS API ──booking.cancelled─▶ [cinema exchange] ──▶ worker.booking.cancelled ─▶ ticket-worker (Go)
                                                                                        │  «возврат платежа»
NestJS API ◀──booking.refunded── [cinema exchange] ◀───────────────────────────────────┘

NestJS API ─booking.transfer_requested─▶ [cinema exchange] ─▶ worker.booking.transfer_requested ─▶ ticket-worker (Go)
                                                                                                   │  «доплата или возврат дельты»
NestJS API ◀──booking.transfer_settled── [cinema exchange] ◀──────────────────────────────────────┘
```

## Структура

Стандартная раскладка растущего сервиса: точка входа отдельно,
внутренности — по пакетам в `internal/` (снаружи не импортируются).

```
cmd/ticket-worker/    main: сборка зависимостей, сигналы, цикл реконнекта
internal/
  config/             конфиг из окружения (env-парсеры, дефолты)
  events/             контракты событий обмена cinema — общие с NestJS
  journal/            журнал проводок: write-ahead вердиктов «банка»
  stats/              атомарные счётчики, срез для /stats
  httpserver/         служебные /health и /stats
  processing/         «платёжный шлюз»: имитация оплаты/возврата, чистая логика
  rabbitmq/           консьюмер: топология, разводка потоков, retry/parking
```

Зависимости текут в одну сторону: `main → rabbitmq → processing → events`,
конфиг читает только `main` и инфраструктура. Routing keys вердиктов —
константы `events.Key*`, в конфиге не дублируются.

## Что делает

1. Слушает очередь `worker.booking.created` (обмен `cinema`, topic, prefetch = 1).
2. Имитирует платёжный шлюз: задержка 1,2–2,8 с + вердикт (~90% успех).
3. Публикует `booking.processed` со статусом `CONFIRMED`/`FAILED`, деталями мест и своим именем.
4. Сага отмены: слушает `worker.booking.cancelled`, «возвращает платёж»
   (0,8–1,6 с, ~90% успех) и публикует `booking.refunded` с вердиктом
   `CANCELLED`/`REFUND_FAILED`.
5. Перенос на другой сеанс (этап 43): слушает `worker.booking.transfer_requested`,
   проводит дельту цены — доплату (параметры оплаты) или возврат (параметры
   возврата), равные цены проходят без «банка» — и публикует
   `booking.transfer_settled` с вердиктом `SETTLED`/`FAILED`.
6. Автоматический реконнект к брокеру с бэкоффом, `ack`/`nack` с ретраем при сбое публикации.
7. Журнал проводок (write-ahead): вердикты переживают краш процесса —
   подробности ниже.
8. Отдаёт метрики: `GET /health`, `GET /stats`, `GET /metrics`.

## Журнал проводок

Краш между проведением «банка» и публикацией вердикта — это ределивери
и **повторное проведение денег**. Журнал закрывает окно: append-only
JSONL с fsync после каждой записи, каждая операция идёт по цепочке

```
BEGIN ──▶ «банк» ──▶ VERDICT (routing key + тело байт-в-байт) ──▶ publish ──▶ Ack ──▶ DONE
```

- **краш после VERDICT, до публикации** — реплей при старте переиздаёт
  вердикт из журнала, «банк» не повторяется. Дубли переиздания гасит API:
  идемпотентность вердиктов по статусам брони и строк сдач/переносов;
- **краш между BEGIN и VERDICT** — операция считается прерванной: заряд
  «материализуется» вердиктом, которого нет, поэтому брокер просто вернёт
  сообщение, и «банк» проведёт его заново — это безопасно;
- **живой ределивери** (потеря Ack на живом подключении): вердикт по ключу
  операции уже в журнале — консьюмер переиздаёт его без запуска «банка»;
- оборванная хвостовая строка (краш на середине записи) обрезается
  реплеем, файл продолжает работать.

Ключ операции — routing key события + идентификатор сущности
(`booking.created:<bookingId>`, `booking.partial_refund:<refundId>`,
`booking.transfer_requested:<transferId>` …).

Файл растёт без ротации — для стенда это копейки (три строки на операцию);
счётчики `cine_worker_verdicts_replayed_total` и
`cine_worker_bank_interrupted_total` показывают здоровье механизма.

Сбой записи в журнал не валит проводку: воркер деградирует к поведению
без журнала с warn в логе. В k8s журнал живёт в ephemeral-слое пода —
чтобы реплей работал сквозь рестарты, смонтируйте persistent volume
по `JOURNAL_PATH`.

## Эксплуатационные ручки

Парковка — терминальная стадия топологии надёжности: туда падают
«ядовитые» сообщения и исчерпавшие попытки. Когда причина починена,
сообщения можно вернуть в работу, не поднимая брокер вручную:

```bash
# глубина парковок по каждой рабочей очереди
curl -H "X-Admin-Token: cine-admin" http://localhost:8081/admin/parking
# {"worker.booking.created":2,"worker.booking.cancelled":0,...}

# вернуть до 10 сообщений из парковки оплат в работу
curl -X POST -H "X-Admin-Token: cine-admin" \
  -d '{"queue":"worker.booking.created","limit":10}' \
  http://localhost:8081/admin/requeue
# {"queue":"worker.booking.created","moved":2}
```

Переигранное сообщение публикуется в обмен с исходным routing key
(суффикс «.parking» снят) со сброшенным счётчиком попыток — у него
полный запас ретраев. Если публикация не удалась, сообщение остаётся
на парковке (nack без requeue). Ручки принимают только рабочие очереди
этого воркера; доступ — по `X-Admin-Token` (сравнение без раннего
выхода; `ADMIN_TOKEN=""` выключает ручки — 503).

## Переменные окружения

| Переменная | По умолчанию | Описание |
|---|---|---|
| `AMQP_URL` | `amqp://guest:guest@localhost:5672/` | адрес RabbitMQ |
| `HTTP_ADDR` | `:8081` | адрес health/stats |
| `WORKER_ID` | `go-worker-1` | имя воркера (видно в брони) |
| `PROCESS_MIN_MS` / `PROCESS_MAX_MS` | `1200` / `2800` | границы «оплаты» |
| `SUCCESS_RATE` | `0.9` | вероятность успеха оплаты |
| `REFUND_MIN_MS` / `REFUND_MAX_MS` | `800` / `1600` | границы «возврата» |
| `REFUND_SUCCESS_RATE` | `0.9` | вероятность успешного возврата |
| `JOURNAL_PATH` | `ticket-worker.journal.jsonl` | файл журнала проводок; `off` — выключить |
| `ADMIN_TOKEN` | `cine-admin` | токен /admin-ручек; пустое значение выключает |
| `REPORTS_DIR` | `reports` | папка дневных выписок кассы |

## Локальный запуск

```bash
go run ./cmd/ticket-worker
# или в составе всего стенда, из корня fullstackProject:
docker compose up --build worker
```

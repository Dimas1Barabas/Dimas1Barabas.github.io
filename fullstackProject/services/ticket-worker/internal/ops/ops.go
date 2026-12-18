// Package ops — эксплуатационные ручки воркера: глубина «парковок»
// и переигрывание припаркованных сообщений. Парковка — терминальная
// стадия топологии надёжности (ядовитые и исчерпавшие попытки сообщения);
// когда причина падения починена, сообщения можно вернуть в работу.
//
// Каждая ручка открывает собственное короткое подключение к брокеру:
// запросы редкие, делиться каналом консьюмера незачем.
package ops

import (
	"context"
	"fmt"
	"strings"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"

	"ticket-worker/internal/config"
)

// retryHeader — счётчик попыток обработки; при переигрывании сбрасываем,
// чтобы у сообщения был полный запас попыток (имя — то же, что в rabbitmq).
const retryHeader = "x-retry-count"

// Service — ручки поверх брокера; консумент событий не трогает.
type Service struct {
	cfg config.Config
}

// New собирает сервис ручек.
func New(cfg config.Config) *Service {
	return &Service{cfg: cfg}
}

// queues — рабочие очереди воркера: и парковок, и переигрывания.
func (s *Service) queues() []string {
	return []string{s.cfg.InQueue, s.cfg.CancelQueue, s.cfg.PartialQueue, s.cfg.TransferQueue, s.cfg.ReseatQueue, s.cfg.ExtendQueue, s.cfg.ExpireQueue}
}

// known говорит, рабочая ли это очередь воркера: переигрывать можно
// только своё — произвольные имена не пускаем.
func (s *Service) known(queue string) bool {
	for _, q := range s.queues() {
		if q == queue {
			return true
		}
	}
	return false
}

// ParkingDepth отдаёт глубину парковок: сколько сообщений лежит
// в `<очередь>.parking` по каждой рабочей очереди.
func (s *Service) ParkingDepth() (map[string]int64, error) {
	conn, ch, err := s.connect()
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close() }()

	out := make(map[string]int64, len(s.queues()))
	for _, q := range s.queues() {
		// пассивная декларация не создаёт ничего — только метрики
		dq, err := ch.QueueDeclarePassive(q+".parking", true, false, false, false, nil)
		if err != nil {
			return nil, fmt.Errorf("парковка %s: %w", q, err)
		}
		out[q] = int64(dq.Messages)
	}
	return out, nil
}

// Requeue возвращает до limit припаркованных сообщений рабочей очереди
// обратно в работу: publish в обмен с исходным routing key (суффикс
// «.parking» снят) со сброшенным счётчиком попыток, исходное — Ack.
// Возвращает, сколько сообщений удалось вернуть.
func (s *Service) Requeue(ctx context.Context, queue string, limit int) (int, error) {
	if !s.known(queue) {
		return 0, fmt.Errorf("не рабочая очередь воркера: %s", queue)
	}
	if limit <= 0 {
		return 0, fmt.Errorf("limit должен быть положительным")
	}

	conn, ch, err := s.connect()
	if err != nil {
		return 0, err
	}
	defer func() { _ = conn.Close() }()

	moved := 0
	for moved < limit {
		d, ok, err := ch.Get(queue+".parking", false)
		if err != nil {
			return moved, fmt.Errorf("чтение парковки %s: %w", queue, err)
		}
		if !ok {
			break // парковка пуста
		}
		// припаркованное сообщение несёт RK с суффиксом «.parking» —
		// в работу оно возвращается исходным ключом потока
		rk := strings.TrimSuffix(d.RoutingKey, ".parking")
		headers := amqp.Table{}
		for k, v := range d.Headers {
			if k == retryHeader {
				continue // попытки начинаются заново
			}
			headers[k] = v
		}
		if err := ch.PublishWithContext(ctx, s.cfg.Exchange, rk, false, false,
			amqp.Publishing{
				ContentType:  d.ContentType,
				DeliveryMode: amqp.Persistent,
				Timestamp:    d.Timestamp,
				Body:         d.Body,
				Headers:      headers,
			}); err != nil {
			_ = d.Nack(false, false) // вернуть на парковку, не терять
			return moved, fmt.Errorf("публикация переигранного: %w", err)
		}
		_ = d.Ack(false)
		moved++
	}
	return moved, nil
}

// ParkedMessage — припаркованное сообщение глазами инспекта: что лежит,
// сколько попыток потрачено и чем упало. Body — исходное тело строкой,
// байт-в-байт: в парковке лежат и «ядовитые» сообщения, чьё тело JSON'ом
// не является, — инспект обязан показывать их без падения сериализации.
type ParkedMessage struct {
	RoutingKey string    `json:"routingKey"`
	Attempts   int       `json:"attempts"`
	LastError  string    `json:"lastError"`
	Timestamp  time.Time `json:"timestamp"`
	Body       string    `json:"body"`
}

// Parked показывает до limit сообщений из парковки рабочей очереди —
// заглянуть, не переигрывая. Читает Get'ом без ack'а: разрыв короткого
// подключения возвращает всё прочитанное на парковку, сообщения
// не двигаются с места.
func (s *Service) Parked(_ context.Context, queue string, limit int) ([]ParkedMessage, error) {
	if !s.known(queue) {
		return nil, fmt.Errorf("не рабочая очередь воркера: %s", queue)
	}
	if limit <= 0 {
		return nil, fmt.Errorf("limit должен быть положительным")
	}

	conn, ch, err := s.connect()
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close() }() // unacked возвращаются на парковку

	out := []ParkedMessage{}
	for len(out) < limit {
		d, ok, err := ch.Get(queue+".parking", false)
		if err != nil {
			return out, fmt.Errorf("чтение парковки %s: %w", queue, err)
		}
		if !ok {
			break // парковка пуста
		}
		m := ParkedMessage{
			RoutingKey: d.RoutingKey,
			Timestamp:  d.Timestamp,
			Body:       string(d.Body),
		}
		// AMQP-типы целого зависят от брокера — принимаем всё int-семейство
		switch v := d.Headers[retryHeader].(type) {
		case int:
			m.Attempts = v
		case int16:
			m.Attempts = int(v)
		case int32:
			m.Attempts = int(v)
		case int64:
			m.Attempts = int(v)
		}
		if s, ok := d.Headers["x-last-error"].(string); ok {
			m.LastError = s
		}
		out = append(out, m)
	}
	return out, nil
}

// connect поднимает короткое подключение к брокеру для одной ручки.
func (s *Service) connect() (*amqp.Connection, *amqp.Channel, error) {
	conn, err := amqp.Dial(s.cfg.AMQPURL)
	if err != nil {
		return nil, nil, fmt.Errorf("подключение к RabbitMQ: %w", err)
	}
	ch, err := conn.Channel()
	if err != nil {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("канал: %w", err)
	}
	return conn, ch, nil
}

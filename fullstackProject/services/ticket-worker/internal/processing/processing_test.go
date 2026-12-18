package processing

import (
	"strings"
	"testing"
	"time"

	"ticket-worker/internal/events"
)

func testProcessor() *Processor {
	// миллисекундные задержки — тесты не спят по две секунды
	return &Processor{
		WorkerID:          "go-worker-test",
		PayMin:            time.Millisecond,
		PayMax:            2 * time.Millisecond,
		PaySuccessRate:    1,
		RefundMin:         time.Millisecond,
		RefundMax:         2 * time.Millisecond,
		RefundSuccessRate: 1,
	}
}

func TestExpired(t *testing.T) {
	p := testProcessor()
	now := time.Date(2026, 9, 13, 12, 0, 0, 0, time.UTC)
	ev := events.BookingPaymentTimeout{BookingID: "booking-42"}

	got := p.Expired(ev, now)

	if got.BookingID != ev.BookingID {
		t.Fatalf("bookingId = %q, want %q", got.BookingID, ev.BookingID)
	}
	if got.ProcessedBy != p.WorkerID {
		t.Fatalf("processedBy = %q, want %q", got.ProcessedBy, p.WorkerID)
	}
	if got.Message == "" {
		t.Fatal("message пуст — API покажет его пользователю")
	}
	// API читает expiredAt как ISO-дату (new Date(...))
	parsed, err := time.Parse(time.RFC3339, got.ExpiredAt)
	if err != nil {
		t.Fatalf("expiredAt не RFC3339: %v", err)
	}
	if !parsed.Equal(now) {
		t.Fatalf("expiredAt = %v, want %v", parsed, now)
	}
}

func TestProcessVerdicts(t *testing.T) {
	ev := events.BookingCreated{
		BookingID: "b-1", MovieTitle: "Тест", Seats: []string{"5-7"}, TotalRub: 500,
	}

	t.Run("ставка 1 — всегда CONFIRMED", func(t *testing.T) {
		p := testProcessor()
		for range 5 {
			if got := p.Process(ev); got.Status != "CONFIRMED" {
				t.Fatalf("status = %q, want CONFIRMED", got.Status)
			}
		}
	})

	t.Run("ставка 0 — всегда FAILED", func(t *testing.T) {
		p := testProcessor()
		p.PaySuccessRate = 0
		for range 5 {
			got := p.Process(ev)
			if got.Status != "FAILED" {
				t.Fatalf("status = %q, want FAILED", got.Status)
			}
			if got.ProcessedBy != p.WorkerID {
				t.Fatalf("processedBy = %q, want %q", got.ProcessedBy, p.WorkerID)
			}
		}
	})
}

func TestRefundVerdicts(t *testing.T) {
	ev := events.BookingCancelled{
		BookingID: "b-2", MovieTitle: "Тест", Seats: []string{"1-2"}, TotalRub: 300,
	}

	t.Run("ставка 1 — CANCELLED", func(t *testing.T) {
		p := testProcessor()
		got := p.Refund(ev)
		if got.Status != "CANCELLED" {
			t.Fatalf("status = %q, want CANCELLED", got.Status)
		}
	})

	t.Run("ставка 0 — REFUND_FAILED", func(t *testing.T) {
		p := testProcessor()
		p.RefundSuccessRate = 0
		got := p.Refund(ev)
		if got.Status != "REFUND_FAILED" {
			t.Fatalf("status = %q, want REFUND_FAILED", got.Status)
		}
	})
}

func TestPartialRefundVerdicts(t *testing.T) {
	ev := events.BookingPartialRefund{
		BookingID: "b-3", RefundID: "r-1", MovieTitle: "Тест",
		Seats: []string{"5-7"}, AmountRub: 250,
	}

	t.Run("ставка 1 — REFUNDED с refundId", func(t *testing.T) {
		p := testProcessor()
		for range 3 {
			got := p.PartialRefund(ev)
			if got.Status != "REFUNDED" {
				t.Fatalf("status = %q, want REFUNDED", got.Status)
			}
			if got.RefundID != ev.RefundID {
				t.Fatalf("refundId = %q, want %q", got.RefundID, ev.RefundID)
			}
			if got.BookingID != ev.BookingID {
				t.Fatalf("bookingId = %q, want %q", got.BookingID, ev.BookingID)
			}
			if got.Message == "" {
				t.Fatal("message пуст — API покажет его в строке сдачи")
			}
			parsed, err := time.Parse(time.RFC3339, got.ProcessedAt)
			if err != nil {
				t.Fatalf("processedAt не RFC3339: %v", err)
			}
			if parsed.Before(time.Now().Add(-time.Minute)) {
				t.Fatalf("processedAt в прошлом: %v", parsed)
			}
		}
	})

	t.Run("ставка 0 — REFUND_FAILED, бронь цела", func(t *testing.T) {
		p := testProcessor()
		p.RefundSuccessRate = 0
		got := p.PartialRefund(ev)
		if got.Status != "REFUND_FAILED" {
			t.Fatalf("status = %q, want REFUND_FAILED", got.Status)
		}
		if got.RefundID != ev.RefundID {
			t.Fatalf("refundId = %q, want %q", got.RefundID, ev.RefundID)
		}
		if got.Message == "" {
			t.Fatal("message пуст — строка сдачи должна объяснить отказ")
		}
	})
}

func TestTransferVerdicts(t *testing.T) {
	base := events.BookingTransferRequested{
		BookingID: "b-4", TransferID: "t-1", MovieTitle: "Тест",
		FromSessionAt: "2026-12-04T18:00:00Z", ToSessionAt: "2026-12-04T21:00:00Z",
		ToHall: "Красный", Seats: []string{"5-7", "5-8"},
	}

	t.Run("доплата, ставка 1 — SETTLED с transferId", func(t *testing.T) {
		p := testProcessor()
		ev := base
		ev.PayRub = 200
		for range 3 {
			got := p.Transfer(ev)
			if got.Status != "SETTLED" {
				t.Fatalf("status = %q, want SETTLED", got.Status)
			}
			if got.TransferID != ev.TransferID {
				t.Fatalf("transferId = %q, want %q", got.TransferID, ev.TransferID)
			}
			if got.BookingID != ev.BookingID {
				t.Fatalf("bookingId = %q, want %q", got.BookingID, ev.BookingID)
			}
			if got.Message == "" {
				t.Fatal("message пуст — API покажет его в строке переноса")
			}
			parsed, err := time.Parse(time.RFC3339, got.ProcessedAt)
			if err != nil {
				t.Fatalf("processedAt не RFC3339: %v", err)
			}
			if parsed.Before(time.Now().Add(-time.Minute)) {
				t.Fatalf("processedAt в прошлом: %v", parsed)
			}
		}
	})

	t.Run("доплата, ставка 0 — FAILED, бронь на исходном", func(t *testing.T) {
		p := testProcessor()
		p.PaySuccessRate = 0
		ev := base
		ev.PayRub = 200
		got := p.Transfer(ev)
		if got.Status != "FAILED" {
			t.Fatalf("status = %q, want FAILED", got.Status)
		}
		if got.TransferID != ev.TransferID {
			t.Fatalf("transferId = %q, want %q", got.TransferID, ev.TransferID)
		}
		if got.Message == "" {
			t.Fatal("message пуст — отказ должен объясниться")
		}
	})

	t.Run("возврат, ставка 1 — SETTLED", func(t *testing.T) {
		p := testProcessor()
		ev := base
		ev.MoneyBackRub = 300
		ev.BonusBackRub = 50
		if got := p.Transfer(ev); got.Status != "SETTLED" {
			t.Fatalf("status = %q, want SETTLED", got.Status)
		}
	})

	t.Run("возврат, ставка 0 — FAILED", func(t *testing.T) {
		p := testProcessor()
		p.RefundSuccessRate = 0
		ev := base
		ev.MoneyBackRub = 300
		if got := p.Transfer(ev); got.Status != "FAILED" {
			t.Fatalf("status = %q, want FAILED", got.Status)
		}
	})

	t.Run("без денег — SETTLED даже при нулевых ставках", func(t *testing.T) {
		p := testProcessor()
		p.PaySuccessRate = 0
		p.RefundSuccessRate = 0
		for range 3 {
			got := p.Transfer(base)
			if got.Status != "SETTLED" {
				t.Fatalf("status = %q, want SETTLED: цены равны, банку нечего делать", got.Status)
			}
		}
	})
}

func TestReseatVerdicts(t *testing.T) {
	base := events.BookingReseatRequested{
		BookingID: "b-5", ReseatID: "r-1", MovieTitle: "Тест",
		SessionAt: "2026-12-15T18:00:00Z", Hall: "Красный",
		FromSeats: []string{"5-7", "5-8"}, ToSeats: []string{"5-8", "6-1"},
	}

	t.Run("всегда SETTLED с reseatId — банка нет при любых ставках", func(t *testing.T) {
		p := testProcessor()
		p.PaySuccessRate = 0
		p.RefundSuccessRate = 0
		for range 3 {
			got := p.Reseat(base)
			if got.Status != "SETTLED" {
				t.Fatalf("status = %q, want SETTLED: пересадка безденежна, отказывать нечему", got.Status)
			}
			if got.ReseatID != base.ReseatID {
				t.Fatalf("reseatId = %q, want %q", got.ReseatID, base.ReseatID)
			}
			if got.BookingID != base.BookingID {
				t.Fatalf("bookingId = %q, want %q", got.BookingID, base.BookingID)
			}
			parsed, err := time.Parse(time.RFC3339, got.ProcessedAt)
			if err != nil {
				t.Fatalf("processedAt не RFC3339: %v", err)
			}
			if parsed.Before(time.Now().Add(-time.Minute)) {
				t.Fatalf("processedAt в прошлом: %v", parsed)
			}
		}
	})

	t.Run("сообщение объясняет пересадку местами и сеансом", func(t *testing.T) {
		got := testProcessor().Reseat(base)
		for _, want := range []string{"5-7", "5-8", "6-1", "без доплаты"} {
			if !strings.Contains(got.Message, want) {
				t.Fatalf("message %q не содержит %q", got.Message, want)
			}
		}
	})
}

func TestExtendVerdicts(t *testing.T) {
	base := events.BookingExtendRequested{
		BookingID: "b-6", ExtendID: "e-1", MovieTitle: "Тест",
		SessionAt: "2026-12-17T18:00:00Z", Hall: "Красный",
		FromSeats: []string{"5-7", "5-8"}, AddSeats: []string{"5-9", "5-10"},
	}

	t.Run("доплата, ставка 1 — SETTLED с extendId", func(t *testing.T) {
		p := testProcessor()
		ev := base
		ev.PayRub = 840
		for range 3 {
			got := p.Extend(ev)
			if got.Status != "SETTLED" {
				t.Fatalf("status = %q, want SETTLED", got.Status)
			}
			if got.ExtendID != ev.ExtendID {
				t.Fatalf("extendId = %q, want %q", got.ExtendID, ev.ExtendID)
			}
			if got.BookingID != ev.BookingID {
				t.Fatalf("bookingId = %q, want %q", got.BookingID, ev.BookingID)
			}
			for _, want := range []string{"840", "5-9", "5-10"} {
				if !strings.Contains(got.Message, want) {
					t.Fatalf("message %q не содержит %q", got.Message, want)
				}
			}
			parsed, err := time.Parse(time.RFC3339, got.ProcessedAt)
			if err != nil {
				t.Fatalf("processedAt не RFC3339: %v", err)
			}
			if parsed.Before(time.Now().Add(-time.Minute)) {
				t.Fatalf("processedAt в прошлом: %v", parsed)
			}
		}
	})

	t.Run("доплата, ставка 0 — FAILED, бронь без новых мест", func(t *testing.T) {
		p := testProcessor()
		p.PaySuccessRate = 0
		ev := base
		ev.PayRub = 840
		got := p.Extend(ev)
		if got.Status != "FAILED" {
			t.Fatalf("status = %q, want FAILED", got.Status)
		}
		if got.ExtendID != ev.ExtendID {
			t.Fatalf("extendId = %q, want %q", got.ExtendID, ev.ExtendID)
		}
		if got.Message == "" {
			t.Fatal("message пуст — строка дополнения должна объяснить отказ")
		}
	})

	t.Run("нулевая доплата — SETTLED без «банка» при любых ставках", func(t *testing.T) {
		p := testProcessor()
		p.PaySuccessRate = 0
		ev := base
		ev.PayRub = 0
		for range 3 {
			if got := p.Extend(ev); got.Status != "SETTLED" {
				t.Fatalf("status = %q, want SETTLED: банку нечего проводить", got.Status)
			}
		}
	})
}

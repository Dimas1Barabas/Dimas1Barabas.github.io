package rabbitmq

import (
	"testing"
	"time"

	"ticket-worker/internal/events"
)

// Ключ проводки отмены обязан различать честный повтор отмены
// (после REFUND_FAILED бронь снова CONFIRMED и отменяется заново —
// это НОВАЯ операция со своим розыгрышем «банка») и ределивери того
// же сообщения. Ран 49279386610: ключ только по bookingId переиздавал
// старый отказ без «банка», бронь застревала неотменяемой.
func TestJournalKeyCancelledSeparatesRepeatFromRedelivery(t *testing.T) {
	first := events.BookingCancelled{
		BookingID: "b-1", TotalRub: 320,
		CancelledAt: time.Date(2026, 12, 14, 12, 1, 20, 0, time.UTC),
	}
	// дубль того же сообщения — то же время отмены
	dup := first
	// честный повтор: новая отмена той же брони мгновениями позже
	repeat := first
	repeat.CancelledAt = first.CancelledAt.Add(700 * time.Millisecond)
	// другая бронь, отменённая в ту же миллисекунду
	other := first
	other.BookingID = "b-2"

	k1 := journalKeyCancelled(first)
	if k1 != journalKeyCancelled(dup) {
		t.Fatalf("ределивери должен находить ту же проводку: %q ≠ %q",
			k1, journalKeyCancelled(dup))
	}
	if k1 == journalKeyCancelled(repeat) {
		t.Fatalf("повторная отмена — новая проводка, а ключ совпал: %q", k1)
	}
	if k1 == journalKeyCancelled(other) {
		t.Fatalf("отмены разных броней не могут делить ключ: %q", k1)
	}
	if want := "booking.cancelled:b-1:" + first.CancelledAt.Format(time.RFC3339Nano); k1 != want {
		t.Fatalf("ключ = %q, want %q", k1, want)
	}
}

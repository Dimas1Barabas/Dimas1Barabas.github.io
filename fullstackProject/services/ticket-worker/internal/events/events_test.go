package events

// Контракт под замком: routing key и JSON-поля событий читают обе стороны
// обмена «cinema» (NestJS API и Go-воркер), смена любого имени —
// межсервисный релиз, а не правка наугад. Тесты фиксируют имена так,
// что добавление поля требует сознательного обновления списка.

import (
	"encoding/json"
	"reflect"
	"sort"
	"testing"
)

func TestRoutingKeyWireNames(t *testing.T) {
	keys := []string{
		KeyCreated, KeyProcessed, KeyCancelled, KeyRefunded,
		KeyPaymentTimeout, KeyExpired,
		KeyPartialRefund, KeyPartialRefunded,
		KeyTransfer, KeyTransferSettled,
		KeyReseat, KeyReseatSettled,
		KeyExtend, KeyExtendSettled,
	}
	want := []string{
		"booking.created", "booking.processed", "booking.cancelled", "booking.refunded",
		"booking.payment.timeout", "booking.expired",
		"booking.partial_refund", "booking.partial_refunded",
		"booking.transfer_requested", "booking.transfer_settled",
		"booking.reseat_requested", "booking.reseat_settled",
		"booking.extend_requested", "booking.extend_settled",
	}
	if !reflect.DeepEqual(keys, want) {
		t.Fatalf("routing key изменился:\n got %v\nwant %v", keys, want)
	}
}

func TestJSONFieldNames(t *testing.T) {
	cases := []struct {
		name  string
		event any
		want  []string
	}{
		{"BookingCreated", BookingCreated{}, []string{"bookingId", "movieId", "movieTitle", "customerName", "seats", "totalRub", "createdAt"}},
		{"BookingProcessed", BookingProcessed{}, []string{"bookingId", "status", "message", "processedBy", "processedAt"}},
		{"BookingCancelled", BookingCancelled{}, []string{"bookingId", "movieId", "movieTitle", "customerName", "seats", "totalRub", "cancelledAt"}},
		{"BookingRefunded", BookingRefunded{}, []string{"bookingId", "status", "message", "processedBy", "processedAt"}},
		{"BookingPaymentTimeout", BookingPaymentTimeout{}, []string{"bookingId"}},
		{"BookingExpired", BookingExpired{}, []string{"bookingId", "message", "processedBy", "expiredAt"}},
		{"BookingPartialRefund", BookingPartialRefund{}, []string{"bookingId", "refundId", "movieId", "movieTitle", "customerName", "seats", "amountRub", "requestedAt"}},
		{"BookingPartialRefunded", BookingPartialRefunded{}, []string{"bookingId", "refundId", "status", "message", "processedBy", "processedAt"}},
		{"BookingTransferRequested", BookingTransferRequested{}, []string{"bookingId", "transferId", "movieId", "movieTitle", "fromSessionId", "fromSessionAt", "toSessionId", "toSessionAt", "toHall", "customerName", "seats", "payRub", "moneyBackRub", "bonusBackRub", "giftBackRub", "requestedAt"}},
		{"BookingTransferSettled", BookingTransferSettled{}, []string{"bookingId", "transferId", "status", "message", "processedBy", "processedAt"}},
		{"BookingReseatRequested", BookingReseatRequested{}, []string{"bookingId", "reseatId", "movieId", "movieTitle", "sessionId", "sessionAt", "hall", "customerName", "fromSeats", "toSeats", "requestedAt"}},
		{"BookingReseatSettled", BookingReseatSettled{}, []string{"bookingId", "reseatId", "status", "message", "processedBy", "processedAt"}},
		{"BookingExtendRequested", BookingExtendRequested{}, []string{"bookingId", "extendId", "movieId", "movieTitle", "sessionId", "sessionAt", "hall", "customerName", "fromSeats", "addSeats", "payRub", "requestedAt"}},
		{"BookingExtendSettled", BookingExtendSettled{}, []string{"bookingId", "extendId", "status", "message", "processedBy", "processedAt"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(tc.event)
			if err != nil {
				t.Fatal(err)
			}
			var m map[string]any
			if err := json.Unmarshal(raw, &m); err != nil {
				t.Fatal(err)
			}
			got := make([]string, 0, len(m))
			for k := range m {
				got = append(got, k)
			}
			sort.Strings(got)
			want := append([]string(nil), tc.want...)
			sort.Strings(want)
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("поля JSON события %s:\n got %v\nwant %v", tc.name, got, want)
			}
		})
	}
}

func TestBookingExtendRequestedRoundTrip(t *testing.T) {
	// тело, каким его шлёт API (этап 47): строковые даты, коды мест
	const body = `{
		"bookingId": "b-1", "extendId": "e-1",
		"movieId": "m-1", "movieTitle": "Сирано",
		"sessionId": "s-9", "sessionAt": "2026-12-21T19:00:00Z", "hall": "Красный",
		"customerName": "Ада",
		"fromSeats": ["5-7"], "addSeats": ["5-8", "5-9"],
		"payRub": 800, "requestedAt": "2026-12-20T10:00:00Z"
	}`
	var got BookingExtendRequested
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	want := BookingExtendRequested{
		BookingID: "b-1", ExtendID: "e-1",
		MovieID: "m-1", MovieTitle: "Сирано",
		SessionID: "s-9", SessionAt: "2026-12-21T19:00:00Z", Hall: "Красный",
		CustomerName: "Ада",
		FromSeats:    []string{"5-7"}, AddSeats: []string{"5-8", "5-9"},
		PayRub: 800, RequestedAt: "2026-12-20T10:00:00Z",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("round-trip дополнения:\n got %+v\nwant %+v", got, want)
	}
	// и обратно в провод: строковое поле не должно расщепиться
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	var back map[string]any
	if err := json.Unmarshal(raw, &back); err != nil {
		t.Fatal(err)
	}
	if back["sessionAt"] != "2026-12-21T19:00:00Z" {
		t.Fatalf("sessionAt в проводе = %v, want исходная ISO-строка", back["sessionAt"])
	}
}

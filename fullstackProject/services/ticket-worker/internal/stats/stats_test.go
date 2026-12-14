package stats

import "testing"

// Snapshot — единственный читатель атомиков: витрина /stats и пром-экспорт
// берут значения из него, поэтому имена полей — межсервисный контракт.
func TestSnapshot(t *testing.T) {
	st := New("go-worker-test")
	st.Received.Store(10)
	st.Confirmed.Store(6)
	st.Failed.Store(2)
	st.Expired.Store(1)
	st.Refunds.Store(3)
	st.RefundFailed.Store(1)
	// сдачи мест (этап 42): свои счётчики рядом с полными возвратами
	st.PartialRefunds.Store(2)
	st.PartialFailed.Store(1)
	// переносы сеансов (этап 43): своя пара
	st.Transfers.Store(4)
	st.TransferFailed.Store(1)
	// пересадки в рамках сеанса (этап 45): безденежная сага — одна цифра
	st.Reseats.Store(2)
	st.Errors.Store(0)

	snap := st.Snapshot()
	want := map[string]any{
		"workerId":       "go-worker-test",
		"received":       int64(10),
		"confirmed":      int64(6),
		"failed":         int64(2),
		"expired":        int64(1),
		"refunds":        int64(3),
		"refundFailed":   int64(1),
		"partialRefunds": int64(2),
		"partialFailed":  int64(1),
		"transfers":      int64(4),
		"transferFailed": int64(1),
		"reseats":        int64(2),
		"errors":         int64(0),
	}
	for key, value := range want {
		if snap[key] != value {
			t.Fatalf("snapshot[%q] = %v, want %v", key, snap[key], value)
		}
	}
	if _, ok := snap["uptimeSec"]; !ok {
		t.Fatal("в снапшоте нет uptimeSec")
	}

	// New обязан обнулять счётчики — после рестарта стенда нули честные
	fresh := New("go-worker-2").Snapshot()
	if fresh["confirmed"] != int64(0) || fresh["partialRefunds"] != int64(0) {
		t.Fatalf("свежий воркер не обнулён: %v", fresh)
	}
}

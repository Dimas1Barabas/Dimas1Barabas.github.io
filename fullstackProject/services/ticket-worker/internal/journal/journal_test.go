package journal

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDisabledIsNoop(t *testing.T) {
	j, err := Open("off")
	if err != nil {
		t.Fatalf("Open(off): %v", err)
	}
	defer func() { _ = j.Close() }()

	if err := j.Begin("k"); err != nil {
		t.Fatalf("Begin: %v", err)
	}
	if err := j.Verdict("k", "booking.processed", []byte(`{}`), nil); err != nil {
		t.Fatalf("Verdict: %v", err)
	}
	if _, ok := j.Lookup("k"); ok {
		t.Fatal("выключенный журнал ничего не помнит")
	}
	if got := j.Pending(); len(got) != 0 {
		t.Fatalf("Pending выключенного журнала: %v", got)
	}
	if got := j.Interrupted(); got != 0 {
		t.Fatalf("Interrupted выключенного журнала: %d", got)
	}
	if err := j.Done("k"); err != nil {
		t.Fatalf("Done: %v", err)
	}
}

func TestFullCycle(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal.jsonl")
	j, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	body := []byte(`{"bookingId":"b1","status":"CONFIRMED"}`)
	if err := j.Begin("booking.created:b1"); err != nil {
		t.Fatalf("Begin: %v", err)
	}
	if err := j.Verdict("booking.created:b1", "booking.processed", body, []byte(`{"totalRub":700}`)); err != nil {
		t.Fatalf("Verdict: %v", err)
	}

	// вердикт записан, но цикл не закрыт — проводка в pending
	pending := j.Pending()
	if len(pending) != 1 || pending[0].Key != "booking.created:b1" {
		t.Fatalf("Pending после Verdict: %+v", pending)
	}

	// Lookup работает и до, и после Done: гвард ределивери вечный
	v, ok := j.Lookup("booking.created:b1")
	if !ok || v.RoutingKey != "booking.processed" || string(v.Body) != string(body) {
		t.Fatalf("Lookup: ok=%v v=%+v", ok, v)
	}

	if err := j.Done("booking.created:b1"); err != nil {
		t.Fatalf("Done: %v", err)
	}
	if got := j.Pending(); len(got) != 0 {
		t.Fatalf("Pending после Done: %+v", got)
	}
	if _, ok := j.Lookup("booking.created:b1"); !ok {
		t.Fatal("Lookup после Done должен помнить вердикт")
	}
	if err := j.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

func TestReplayAfterCrashBeforePublish(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal.jsonl")

	// «краш» после Verdict, до публикации: файл просто закрыли
	func() {
		j, err := Open(path)
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		defer func() { _ = j.Close() }()
		_ = j.Begin("booking.transfer_requested:t1")
		_ = j.Verdict("booking.transfer_requested:t1", "booking.transfer_settled",
			[]byte(`{"transferId":"t1","status":"SETTLED"}`), []byte(`{"payRub":300}`))
	}()

	j, err := Open(path)
	if err != nil {
		t.Fatalf("пере-Open: %v", err)
	}
	defer func() { _ = j.Close() }()

	pending := j.Pending()
	if len(pending) != 1 {
		t.Fatalf("незавершённая проводка не найдена: %+v", pending)
	}
	if pending[0].RoutingKey != "booking.transfer_settled" {
		t.Fatalf("routing key: %s", pending[0].RoutingKey)
	}
	if string(pending[0].Body) != `{"transferId":"t1","status":"SETTLED"}` {
		t.Fatalf("тело вердикта не пережило реплей: %s", pending[0].Body)
	}
	if j.Interrupted() != 0 {
		t.Fatalf("Interrupted: %d, ожидался 0", j.Interrupted())
	}

	// завершение после реплея: второе открытие уже чистое
	_ = j.Done("booking.transfer_requested:t1")
	_ = j.Close()
	j2, err := Open(path)
	if err != nil {
		t.Fatalf("третье Open: %v", err)
	}
	defer func() { _ = j2.Close() }()
	if got := j2.Pending(); len(got) != 0 {
		t.Fatalf("Pending после Done: %+v", got)
	}
}

func TestReplayCountsInterruptedBank(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal.jsonl")

	func() {
		j, err := Open(path)
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		defer func() { _ = j.Close() }()
		// один «банк» прошёл целиком, второй прерван крашем
		_ = j.Begin("booking.created:b1")
		_ = j.Verdict("booking.created:b1", "booking.processed", []byte(`{}`), nil)
		_ = j.Done("booking.created:b1")
		_ = j.Begin("booking.partial_refund:r1")
	}()

	j, err := Open(path)
	if err != nil {
		t.Fatalf("пере-Open: %v", err)
	}
	defer func() { _ = j.Close() }()

	if got := j.Interrupted(); got != 1 {
		t.Fatalf("Interrupted: %d, ожидался 1", got)
	}
	if got := j.Pending(); len(got) != 0 {
		t.Fatalf("Pending: %+v, ожидался пуст (вердикта нет — переиздавать нечего)", got)
	}
	if _, ok := j.Lookup("booking.created:b1"); !ok {
		t.Fatal("завершённая проводка должна быть в Lookup")
	}
	if _, ok := j.Lookup("booking.partial_refund:r1"); ok {
		t.Fatal("прерванная проводка не должна иметь вердикта")
	}
}

func TestReplayToleratesTornTail(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal.jsonl")

	func() {
		j, err := Open(path)
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		defer func() { _ = j.Close() }()
		_ = j.Begin("booking.created:b1")
		_ = j.Verdict("booking.created:b1", "booking.processed", []byte(`{"a":1}`), nil)
		_ = j.Done("booking.created:b1")
	}()

	// краш на середине записи: в хвосте — половина JSON-строки
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatalf("дописать обрыв: %v", err)
	}
	if _, err := f.WriteString(`{"key":"booking.created:b2","phase":"VER`); err != nil {
		t.Fatalf("обрыв: %v", err)
	}
	_ = f.Close()

	j, err := Open(path)
	if err != nil {
		t.Fatalf("Open с оборванным хвостом: %v", err)
	}
	defer func() { _ = j.Close() }()

	if _, ok := j.Lookup("booking.created:b1"); !ok {
		t.Fatal("целые записи реплей обязан прочитать")
	}
	if _, ok := j.Lookup("booking.created:b2"); ok {
		t.Fatal("оборванная запись не должна попасть в индексы")
	}
	if got := j.Interrupted(); got != 0 {
		t.Fatalf("Interrupted: %d, ожидался 0", got)
	}

	// журнал продолжает работать поверх оборванного хвоста
	if err := j.Verdict("booking.created:b2", "booking.processed", []byte(`{}`), nil); err != nil {
		t.Fatalf("Verdict поверх обрыва: %v", err)
	}
	if _, ok := j.Lookup("booking.created:b2"); !ok {
		t.Fatal("новая запись поверх обрыва не читается")
	}
}

func TestDoneIsIdempotent(t *testing.T) {
	j, err := Open(filepath.Join(t.TempDir(), "journal.jsonl"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = j.Close() }()

	_ = j.Begin("k")
	_ = j.Verdict("k", "booking.processed", []byte(`{}`), nil)
	if err := j.Done("k"); err != nil {
		t.Fatalf("Done №1: %v", err)
	}
	if err := j.Done("k"); err != nil {
		t.Fatalf("Done №2: %v", err)
	}
	// Done по неизвестному ключу — тоже не ошибка
	if err := j.Done("never-begun"); err != nil {
		t.Fatalf("Done по чужому ключу: %v", err)
	}
	if got := j.Pending(); len(got) != 0 {
		t.Fatalf("Pending: %+v", got)
	}
}

func TestLastVerdictWins(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal.jsonl")

	// теоретический дубль VERDICT по одному ключу: реплей берёт последний
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatalf("создать: %v", err)
	}
	if _, err := f.WriteString(
		`{"key":"k","phase":"VERDICT","routing_key":"booking.processed","body":{"n":1},"ts":"t"}` + "\n" +
			`{"key":"k","phase":"VERDICT","routing_key":"booking.processed","body":{"n":2},"ts":"t"}` + "\n"); err != nil {
		t.Fatalf("записать: %v", err)
	}
	_ = f.Close()

	j, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = j.Close() }()

	v, ok := j.Lookup("k")
	if !ok || string(v.Body) != `{"n":2}` {
		t.Fatalf("Lookup: ok=%v body=%s", ok, v.Body)
	}
}

func TestScanSeesAllPhasesAndEvent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal.jsonl")
	j, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = j.Close() }()
	_ = j.Begin("booking.created:b1")
	_ = j.Verdict("booking.created:b1", "booking.processed",
		[]byte(`{"status":"CONFIRMED"}`), []byte(`{"totalRub":700}`))
	_ = j.Done("booking.created:b1")

	entries, err := j.Scan()
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if len(entries) != 3 {
		t.Fatalf("записей: %d, ожидалось 3 (BEGIN/VERDICT/DONE)", len(entries))
	}
	v := entries[1]
	if v.Phase != PhaseVerdict || v.RoutingKey != "booking.processed" || string(v.Event) != `{"totalRub":700}` {
		t.Fatalf("вердикт-запись: %+v", v)
	}
	if len(v.TS) == 0 {
		t.Fatal("метка времени пуста")
	}

	// выключенный журнал сканируется пустым — репортеру не нужен спец-режим
	off, err := Open("off")
	if err != nil {
		t.Fatalf("Open(off): %v", err)
	}
	defer func() { _ = off.Close() }()
	entries, err = off.Scan()
	if err != nil || len(entries) != 0 {
		t.Fatalf("Scan выключенного: %v %d", err, len(entries))
	}
}

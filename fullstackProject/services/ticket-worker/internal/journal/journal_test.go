package journal

import (
	"os"
	"path/filepath"
	"testing"
	"time"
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

// seedCompactJournal сеет журнал трёх возрастов: закрытая проводка
// восьмидневной давности, вчерашняя закрытая и давний «долг» —
// VERDICT без DONE, чей издатель умер до публикации.
func seedCompactJournal(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "journal.jsonl")
	seed :=
		// старая закрытая проводка — кандидат на вылет
		`{"key":"booking.created:old","phase":"BEGIN","ts":"2026-11-20T10:00:00Z"}` + "\n" +
			`{"key":"booking.created:old","phase":"VERDICT","routing_key":"booking.processed","body":{"status":"CONFIRMED"},"event":{"totalRub":700},"ts":"2026-11-20T10:00:01Z"}` + "\n" +
			`{"key":"booking.created:old","phase":"DONE","ts":"2026-11-20T10:00:02Z"}` + "\n" +
			// старый незакрытый вердикт — долг, переживает любую давность
			`{"key":"booking.created:debt","phase":"BEGIN","ts":"2026-11-20T11:00:00Z"}` + "\n" +
			`{"key":"booking.created:debt","phase":"VERDICT","routing_key":"booking.processed","body":{"status":"CONFIRMED"},"event":{"totalRub":300},"ts":"2026-11-20T11:00:01Z"}` + "\n" +
			// свежая закрытая проводка — остаётся
			`{"key":"booking.created:new","phase":"BEGIN","ts":"2026-12-07T09:00:00Z"}` + "\n" +
			`{"key":"booking.created:new","phase":"VERDICT","routing_key":"booking.processed","body":{"status":"CONFIRMED"},"event":{"totalRub":500},"ts":"2026-12-07T09:00:01Z"}` + "\n" +
			`{"key":"booking.created:new","phase":"DONE","ts":"2026-12-07T09:00:02Z"}` + "\n"
	if err := os.WriteFile(path, []byte(seed), 0o644); err != nil {
		t.Fatalf("посев журнала: %v", err)
	}
	return path
}

func TestCompactDropsOldClosedKeepsDebt(t *testing.T) {
	path := seedCompactJournal(t)
	j, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = j.Close() }()

	// «сейчас» — 2026-12-08, глубина хранения 7 суток:
	// граница проходит между 20 ноября и 7 декабря
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	dropped, err := j.Compact(now, 7)
	if err != nil {
		t.Fatalf("Compact: %v", err)
	}
	if dropped != 3 { // вся цепочка старой закрытой проводки
		t.Fatalf("выпало записей: %d, ожидалось 3", dropped)
	}

	entries, err := j.Scan()
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if len(entries) != 5 { // долг (2) + свежая проводка (3)
		t.Fatalf("записей после компакции: %d, ожидалось 5", len(entries))
	}

	// индексы в памяти — надмножество: старый вердикт помнится до рестарта
	if _, ok := j.Lookup("booking.created:old"); !ok {
		t.Fatal("Lookup спрессованного вердикта до рестарта должен работать")
	}
	if got := j.Pending(); len(got) != 1 || got[0].Key != "booking.created:debt" {
		t.Fatalf("Pending после компакции: %+v", got)
	}

	// рестарт: реплей строит индексы по спрессованному файлу
	j2, err := Open(path)
	if err != nil {
		t.Fatalf("пере-Open: %v", err)
	}
	defer func() { _ = j2.Close() }()
	if _, ok := j2.Lookup("booking.created:old"); ok {
		t.Fatal("спрессованный вердикт не должен пережить рестарт")
	}
	if got := j2.Pending(); len(got) != 1 || got[0].Key != "booking.created:debt" {
		t.Fatalf("долг не пережил рестарт: %+v", got)
	}
	if _, ok := j2.Lookup("booking.created:new"); !ok {
		t.Fatal("свежая проводка должна быть в Lookup")
	}

	// журнал живёт дальше: новые записи ложатся в спрессованный файл
	if err := j2.Verdict("booking.created:next", "booking.processed", []byte(`{}`), nil); err != nil {
		t.Fatalf("Verdict после компакции: %v", err)
	}
	if _, ok := j2.Lookup("booking.created:next"); !ok {
		t.Fatal("новая запись после компакции не читается")
	}
}

func TestCompactNothingToDropKeepsFile(t *testing.T) {
	path := seedCompactJournal(t)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("журнал: %v", err)
	}

	j, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = j.Close() }()

	// «сейчас» — 24 ноября: граница семи суток (17-е) проходит до посева,
	// сворачивать нечего — файл обязан остаться нетронутым
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	dropped, err := j.Compact(now, 7)
	if err != nil {
		t.Fatalf("Compact: %v", err)
	}
	if dropped != 0 {
		t.Fatalf("выпало записей: %d, ожидалось 0", dropped)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("журнал: %v", err)
	}
	if string(before) != string(after) {
		t.Fatal("файл изменился, хотя сворачивать было нечего")
	}

	// выключенный журнал компакция не трогает вовсе
	off, err := Open("off")
	if err != nil {
		t.Fatalf("Open(off): %v", err)
	}
	defer func() { _ = off.Close() }()
	if dropped, err := off.Compact(now, 7); err != nil || dropped != 0 {
		t.Fatalf("Compact выключенного: %d %v", dropped, err)
	}
}

func TestCompactHealsTornTail(t *testing.T) {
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

	// обрыв записи без перевода строки, а затем — новый вердикт поверх:
	// он приклеивается к мусору одной строкой, реплей его не видит
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatalf("дописать обрыв: %v", err)
	}
	if _, err := f.WriteString(`{"key":"booking.created:b2","phase":"VER`); err != nil {
		t.Fatalf("обрыв: %v", err)
	}
	_ = f.Close()
	func() {
		j, err := Open(path)
		if err != nil {
			t.Fatalf("Open с обрывом: %v", err)
		}
		defer func() { _ = j.Close() }()
		_ = j.Verdict("booking.created:b2", "booking.processed", []byte(`{"b":2}`), nil)
	}()

	j, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = j.Close() }()
	if _, ok := j.Lookup("booking.created:b2"); ok {
		t.Fatal("вердикт за обрывом не должен был попасть в реплей")
	}

	// компакция вычищает мусорную строку (приклеенный вердикт не спасаем —
	// строчный формат границ не знает, реплей его и так не видел) —
	// «сейчас» берём машинное: свежие записи помечены им же
	if _, err := j.Compact(time.Now().UTC(), 7); err != nil {
		t.Fatalf("Compact: %v", err)
	}
	healed, err := Open(path)
	if err != nil {
		t.Fatalf("пере-Open: %v", err)
	}
	defer func() { _ = healed.Close() }()
	if _, ok := healed.Lookup("booking.created:b1"); !ok {
		t.Fatal("целая проводка не пережила компакцию")
	}

	// настоящий смысл «зашивания»: записи после компакции переживают
	// рестарт, а до неё тонули в мусорном хвосте
	if err := healed.Verdict("booking.created:b3", "booking.processed", []byte(`{}`), nil); err != nil {
		t.Fatalf("Verdict после компакции: %v", err)
	}
	_ = healed.Close()
	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("Open после записи: %v", err)
	}
	defer func() { _ = reopened.Close() }()
	if _, ok := reopened.Lookup("booking.created:b3"); !ok {
		t.Fatal("запись поверх зашитого файла не видна рестарту")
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

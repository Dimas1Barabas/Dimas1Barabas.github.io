// Package journal — write-ahead журнал проводок воркера. Каждая операция
// «банка» (оплата, возврат, сдача мест, перенос, истечение) отмечается
// записью BEGIN до проведения и VERDICT — после, вместе с телом вердикта
// байт-в-байт; DONE закрывает цикл после публикации и Ack.
//
// Зачем: краш между проведением «банка» и публикацией вердикта сегодня
// означает ределивери и ПОВТОРНОЕ проведение денег. С журналом воркер
// при старте видит вердикты, которые провёл, но не издал, — и переиздаёт
// их без повторного «банка». Обрыв между BEGIN и VERDICT честно считается
// прерванным: заряд «материализуется» вердиктом, которого нет — брокер
// вернёт сообщение, и «банк» проведёт его заново, это безопасно.
//
// Формат — append-only JSONL с fsync после каждой записи; файл переживает
// краш процесса, оборванная хвостовая строка (краш на середине записи)
// при реплее просто обрезается логикой чтения. Идемпотентность переизданных
// вердиктов держит API: статусы строк и брони гасят дубли.
package journal

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"sync"
	"time"
)

// Фазы записи журнала: цепочка BEGIN → VERDICT → DONE.
const (
	PhaseBegin   = "BEGIN"
	PhaseVerdict = "VERDICT"
	PhaseDone    = "DONE"
)

// Stored — вердикт, готовый к переизданию: routing key обмена «cinema»
// и тело сообщения ровно теми же байтами, как оно уходило в публикацию.
// Event — тело события-запроса: суммам выписки кассы нужно знать, ЧТО
// проводили, а не только вердикт.
type Stored struct {
	Key        string
	RoutingKey string
	Body       []byte
	Event      []byte
}

// Entry — запись журнала для чтения (Scan): выписка и инспект ходят
// по истории целиком, фазы им интересны все.
type Entry struct {
	Key        string
	Phase      string
	RoutingKey string
	Body       []byte
	Event      []byte
	TS         string
}

// record — строка JSONL-журнала.
type record struct {
	Key        string          `json:"key"`
	Phase      string          `json:"phase"`
	RoutingKey string          `json:"routing_key,omitempty"`
	Body       json.RawMessage `json:"body,omitempty"`
	Event      json.RawMessage `json:"event,omitempty"`
	TS         string          `json:"ts"`
}

// Journal — открытый на append файл плюс индексы в памяти. Консьюмер
// берёт по одному сообщению за раз (Qos 1), но реплей при старте и Close
// при остановке идут из других goroutine — доступ под мьютексом.
type Journal struct {
	mu sync.Mutex
	f  *os.File
	// все известные вердикты: гвард живого ределивери — если брокер
	// вернул сообщение, чей вердикт уже проведён, «банк» не запускаем
	verdicts map[string]Stored
	// VERDICT без DONE: издать вердикт воркер не успел — переиздать
	// при старте (или следующем реконнекте, если публикация падала)
	pending map[string]Stored
	// BEGIN без VERDICT по итогам реплея: «банк» прерван крашем
	interrupted int
	disabled    bool
}

// Open открывает (или создаёт) журнал по пути path и переигрывает его.
// Пустой путь или "off" — выключенный журнал: все методы становятся
// no-op, реплей пуст, воркер работает как без журнала.
func Open(path string) (*Journal, error) {
	if path == "" || path == "off" {
		return &Journal{
			verdicts: map[string]Stored{},
			pending:  map[string]Stored{},
			disabled: true,
		}, nil
	}
	j := &Journal{
		verdicts: map[string]Stored{},
		pending:  map[string]Stored{},
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_APPEND, 0o644)
	if err != nil {
		return nil, fmt.Errorf("журнал проводок %s: %w", path, err)
	}
	j.f = f
	if err := j.replay(); err != nil {
		_ = f.Close()
		return nil, err
	}
	return j, nil
}

// replay восстанавливает индексы по файлу: VERDICT без DONE — в pending,
// последний VERDICT по ключу — в verdicts, BEGIN без VERDICT — прерванные.
func (j *Journal) replay() error {
	if _, err := j.f.Seek(0, 0); err != nil {
		return fmt.Errorf("журнал: seek: %w", err)
	}
	begins := map[string]bool{}
	sc := bufio.NewScanner(j.f)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		var r record
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			// оборванная хвостовая строка — краш на середине записи;
			// append-only, целых записей после неё не бывает
			break
		}
		switch r.Phase {
		case PhaseBegin:
			begins[r.Key] = true
		case PhaseVerdict:
			delete(begins, r.Key)
			s := Stored{Key: r.Key, RoutingKey: r.RoutingKey, Body: []byte(r.Body), Event: []byte(r.Event)}
			j.verdicts[r.Key] = s
			j.pending[r.Key] = s
		case PhaseDone:
			delete(j.pending, r.Key)
		}
	}
	if err := sc.Err(); err != nil {
		return fmt.Errorf("чтение журнала: %w", err)
	}
	j.interrupted = len(begins)
	if _, err := j.f.Seek(0, 2); err != nil { // обратно в конец для append
		return fmt.Errorf("журнал: seek в конец: %w", err)
	}
	return nil
}

// Begin отмечает начало проведения — строго до вызова «банка».
func (j *Journal) Begin(key string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.disabled {
		return nil
	}
	return j.write(record{Key: key, Phase: PhaseBegin})
}

// Verdict фиксирует вердикт проведённой операции: routing key и тело
// байт-в-байт — их и переиздаст реплей. event — тело события-запроса:
// выписке кассы нужны суммы запроса, а не только вердикт.
func (j *Journal) Verdict(key, routingKey string, body, event []byte) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.disabled {
		return nil
	}
	if err := j.write(record{Key: key, Phase: PhaseVerdict, RoutingKey: routingKey, Body: body, Event: event}); err != nil {
		return err
	}
	s := Stored{Key: key, RoutingKey: routingKey, Body: body, Event: event}
	j.verdicts[key] = s
	j.pending[key] = s
	return nil
}

// Scan читает журнал целиком — от начала файла до последней целой
// строки. Выписке кассы и инспекту нужны все фазы, реплей их трогает
// сам. Выключенный журнал отвечает пустым списком.
func (j *Journal) Scan() ([]Entry, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	out := []Entry{}
	if j.disabled || j.f == nil {
		return out, nil
	}
	if _, err := j.f.Seek(0, 0); err != nil {
		return nil, fmt.Errorf("журнал: seek: %w", err)
	}
	defer func() { _, _ = j.f.Seek(0, 2) }() // вернуть append-позицию

	sc := bufio.NewScanner(j.f)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		var r record
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			break // оборванный хвост — см. replay
		}
		out = append(out, Entry{
			Key:        r.Key,
			Phase:      r.Phase,
			RoutingKey: r.RoutingKey,
			Body:       []byte(r.Body),
			Event:      []byte(r.Event),
			TS:         r.TS,
		})
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("чтение журнала: %w", err)
	}
	return out, nil
}

// Done закрывает цикл после успешной публикации и Ack. Идемпотентен:
// повторный Done по закрытому ключу ничего не пишет.
func (j *Journal) Done(key string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.disabled {
		return nil
	}
	if _, open := j.pending[key]; !open {
		return nil
	}
	if err := j.write(record{Key: key, Phase: PhaseDone}); err != nil {
		return err
	}
	delete(j.pending, key)
	return nil
}

// Lookup отвечает, проведён ли уже вердикт по ключу операции: гвард
// ределивери в живом цикле консьюмера.
func (j *Journal) Lookup(key string) (Stored, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	s, ok := j.verdicts[key]
	return s, ok
}

// Pending отдаёт незавершённые проводки — переиздать при старте.
// Порядок детерминированный (по ключу), чтобы реплей был повторяем.
func (j *Journal) Pending() []Stored {
	j.mu.Lock()
	defer j.mu.Unlock()
	out := make([]Stored, 0, len(j.pending))
	for _, s := range j.pending {
		out = append(out, s)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Key < out[b].Key })
	return out
}

// Interrupted — сколько «банков» прервано крашем по итогам реплея:
// BEGIN есть, вердикта нет. Эти операции брокер вернёт и проведёт заново.
func (j *Journal) Interrupted() int {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.interrupted
}

// Close закрывает файл журнала; повторный вызов безопасен.
func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.f == nil {
		return nil
	}
	err := j.f.Close()
	j.f = nil
	return err
}

// write добавляет строку в файл и выталкивает на диск: запись журнала
// обязана пережить краш, иначе защиты нет.
func (j *Journal) write(r record) error {
	if j.f == nil {
		return fmt.Errorf("журнал закрыт")
	}
	r.TS = time.Now().UTC().Format(time.RFC3339Nano)
	line, err := json.Marshal(r)
	if err != nil {
		return fmt.Errorf("запись журнала: %w", err)
	}
	if _, err := j.f.Write(append(line, '\n')); err != nil {
		return fmt.Errorf("запись журнала: %w", err)
	}
	return j.f.Sync()
}

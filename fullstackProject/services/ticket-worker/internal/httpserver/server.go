// Package httpserver отдаёт служебные эндпоинты: /health для оркестратора,
// /stats — срез счётчиков воркера, /metrics — выгрузку для Prometheus,
// /admin/* — эксплуатационные ручки парковок (по админ-токену).
package httpserver

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"ticket-worker/internal/ledger"
	"ticket-worker/internal/logging"
	"ticket-worker/internal/ops"
	"ticket-worker/internal/promstats"
	"ticket-worker/internal/stats"
)

// ParkingOps — эксплуатационные ручки над парковками (internal/ops);
// интерфейс держит пакет тестируемым без брокера. Parked отдаёт
// тип ops.ParkedMessage — как LedgerSource у выписки: контракт один,
// переупаковки между пакетами нет.
type ParkingOps interface {
	ParkingDepth() (map[string]int64, error)
	Requeue(ctx context.Context, queue string, limit int) (moved int, err error)
	Parked(ctx context.Context, queue string, limit int) ([]ops.ParkedMessage, error)
}

// LedgerSource — живая выписка кассы по журналу проводок (internal/ledger);
// интерфейс держит пакет тестируемым без файла журнала.
type LedgerSource interface {
	Report(day string) (*ledger.Report, error)
}

// Start поднимает HTTP-сервер в горутине и возвращает его — вызывающий
// обязан сделать Shutdown при остановке.
func Start(addr string, st *stats.Stats, ops ParkingOps, src LedgerSource, adminToken string) *http.Server {
	srv := New(addr, st, ops, src, adminToken)
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logging.Error("http: %v", err)
		}
	}()
	logging.Info("http: /health, /stats, /metrics и /admin/* на %s", addr)
	return srv
}

// New собирает сервер без запуска — для main и тестов.
func New(addr string, st *stats.Stats, ops ParkingOps, src LedgerSource, adminToken string) *http.Server {
	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("/stats", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, st.Snapshot())
	})
	// Prometheus скрейпит по расписанию; реестр читает атомики
	// stats.Stats в момент опроса — отдельного учёта здесь нет
	mux.Handle("/metrics", promstats.New(st).Handler())

	// эксплуатационные ручки: глубина парковок, инспект, переигрывание и выписка
	mux.HandleFunc("/admin/parking", adminGuard(adminToken, handleParking(ops)))
	mux.HandleFunc("/admin/parked", adminGuard(adminToken, handleParked(ops)))
	mux.HandleFunc("/admin/requeue", adminGuard(adminToken, handleRequeue(ops)))
	mux.HandleFunc("/admin/report", adminGuard(adminToken, handleReport(src, time.Now)))

	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"service": "ticket-worker",
			"endpoints": []string{
				"/health", "/stats", "/metrics",
				"/admin/parking (GET, токен)", "/admin/parked (GET, токен)",
				"/admin/requeue (POST, токен)",
				"/admin/report (GET, токен)",
			},
		})
	})

	return &http.Server{Addr: addr, Handler: mux}
}

// adminGuard пускает только с верным X-Admin-Token (сравнение без
// раннего выхода). Пустой токен в конфиге ручки выключает — 503.
func adminGuard(token string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if token == "" {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{
				"error": "админ-ручки выключены: задайте ADMIN_TOKEN",
			})
			return
		}
		presented := r.Header.Get("X-Admin-Token")
		if subtle.ConstantTimeCompare([]byte(presented), []byte(token)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "неверный админ-токен"})
			return
		}
		next(w, r)
	}
}

// handleParking — GET: глубина парковки по каждой рабочей очереди.
func handleParking(ops ParkingOps) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "только GET"})
			return
		}
		depth, err := ops.ParkingDepth()
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, depth)
	}
}

// handleParked — GET: инспект парковки — заглянуть в припаркованные
// сообщения, не переигрывая. ?queue=worker.booking.created&limit=5
// (limit по умолчанию 10); сообщения остаются на месте.
func handleParked(ops ParkingOps) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "только GET"})
			return
		}
		queue := r.URL.Query().Get("queue")
		if queue == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "queue: рабочая очередь воркера, например worker.booking.created",
			})
			return
		}
		limit := 10
		if v := r.URL.Query().Get("limit"); v != "" {
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				limit = n
			}
		}
		msgs, err := ops.Parked(r.Context(), queue, limit)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"queue": queue, "messages": msgs})
	}
}

// handleRequeue — POST: вернуть сообщения из парковки в работу.
// Тело: {"queue": "worker.booking.created", "limit": 10}.
func handleRequeue(ops ParkingOps) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "только POST"})
			return
		}
		var req struct {
			Queue string `json:"queue"`
			Limit int    `json:"limit"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "тело: {\"queue\": ..., \"limit\": N}"})
			return
		}
		if req.Limit <= 0 {
			req.Limit = 1
		}
		moved, err := ops.Requeue(r.Context(), req.Queue, req.Limit)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"queue": req.Queue, "moved": moved})
	}
}

// handleReport — GET: живая выписка кассы за сутки, свёрнутая из журнала
// проводок в момент запроса. ?date=YYYY-MM-DD (UTC), без параметра —
// текущие сутки; будущие ещё не проведены — 400. Часы приходят снаружи:
// тестам нужны детерминированные «сегодня».
func handleReport(src LedgerSource, now func() time.Time) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "только GET"})
			return
		}
		today := ledger.SplitDay(now())
		day := r.URL.Query().Get("date")
		if day == "" {
			day = today
		} else if t, err := time.Parse("2006-01-02", day); err != nil || t.Format("2006-01-02") != day || day > today {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "date: прошедшие либо текущие сутки в YYYY-MM-DD (UTC); пусто — сегодня",
			})
			return
		}
		rep, err := src.Report(day)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, rep)
	}
}

func writeJSON(w http.ResponseWriter, code int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(body)
}

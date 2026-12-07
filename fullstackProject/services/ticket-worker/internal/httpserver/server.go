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

	"ticket-worker/internal/logging"
	"ticket-worker/internal/promstats"
	"ticket-worker/internal/stats"
)

// ParkingOps — эксплуатационные ручки над парковками (internal/ops);
// интерфейс держит пакет тестируемым без брокера.
type ParkingOps interface {
	ParkingDepth() (map[string]int64, error)
	Requeue(ctx context.Context, queue string, limit int) (moved int, err error)
}

// Start поднимает HTTP-сервер в горутине и возвращает его — вызывающий
// обязан сделать Shutdown при остановке.
func Start(addr string, st *stats.Stats, ops ParkingOps, adminToken string) *http.Server {
	srv := New(addr, st, ops, adminToken)
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logging.Error("http: %v", err)
		}
	}()
	logging.Info("http: /health, /stats, /metrics и /admin/* на %s", addr)
	return srv
}

// New собирает сервер без запуска — для main и тестов.
func New(addr string, st *stats.Stats, ops ParkingOps, adminToken string) *http.Server {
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

	// эксплуатационные ручки: глубина парковок и переигрывание
	mux.HandleFunc("/admin/parking", adminGuard(adminToken, handleParking(ops)))
	mux.HandleFunc("/admin/requeue", adminGuard(adminToken, handleRequeue(ops)))

	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"service":   "ticket-worker",
			"endpoints": []string{"/health", "/stats", "/metrics", "/admin/parking (GET, токен)", "/admin/requeue (POST, токен)"},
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

func writeJSON(w http.ResponseWriter, code int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(body)
}

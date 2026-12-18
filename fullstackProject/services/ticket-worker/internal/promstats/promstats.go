// Package promstats экспортирует счётчики воркера в формате Prometheus.
//
// Pull-модель: Collector читает атомики stats.Stats в момент скрейпа,
// поэтому double bookkeeping нет — места инкрементов (консьюмер и
// процессор) не меняются ни строкой. Вторая реализация «метрик» рядом
// с JSON-витриной /stats, как задумано гексагонально.
package promstats

import (
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"ticket-worker/internal/stats"
)

// Exporter держит собственный реестр (не глобальный prometheus.DefaultRegisterer):
// тесты получают чистые ряды, приложение — один источник для /metrics.
type Exporter struct {
	registry *prometheus.Registry
}

// New собирает реестр: стандартные go_*/process_* коллекторы + показания
// счётчиков воркера.
func New(st *stats.Stats) *Exporter {
	reg := prometheus.NewRegistry()
	reg.MustRegister(
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
		&statsCollector{st: st},
	)
	return &Exporter{registry: reg}
}

// Handler отдаёт exposition-текст для mux.Handle("/metrics", ...).
func (e *Exporter) Handler() http.Handler {
	return promhttp.HandlerFor(e.registry, promhttp.HandlerOpts{})
}

// statsCollector переводит срез stats.Snapshot в промо-метрики.
type statsCollector struct {
	st *stats.Stats
}

var (
	verdictsDesc = prometheus.NewDesc(
		"cine_worker_verdicts_total",
		"Booking verdicts published by the worker",
		[]string{"verdict"}, nil,
	)
	refundsDesc = prometheus.NewDesc(
		"cine_worker_refunds_total",
		"Refund verdicts of the cancelling saga",
		[]string{"outcome"}, nil,
	)
	partialsDesc = prometheus.NewDesc(
		"cine_worker_partial_refunds_total",
		"Verdicts of the seat-refund flow (partial return, stage 42)",
		[]string{"outcome"}, nil,
	)
	transfersDesc = prometheus.NewDesc(
		"cine_worker_transfers_total",
		"Verdicts of the session-transfer saga (stage 43)",
		[]string{"outcome"}, nil,
	)
	reseatsDesc = prometheus.NewDesc(
		"cine_worker_reseats_total",
		"Verdicts of the in-session seat-reseat saga (stage 45, moneyless — no failed branch)",
		[]string{"outcome"}, nil,
	)
	extendsDesc = prometheus.NewDesc(
		"cine_worker_extends_total",
		"Verdicts of the booking-extend saga (extra seats, stage 47)",
		[]string{"outcome"}, nil,
	)
	receivedDesc = prometheus.NewDesc(
		"cine_worker_events_received_total",
		"Booking events taken from RabbitMQ queues",
		nil, nil,
	)
	errorsDesc = prometheus.NewDesc(
		"cine_worker_errors_total",
		"Processing errors (nack to retry/dead-letter)",
		nil, nil,
	)
	replayedDesc = prometheus.NewDesc(
		"cine_worker_verdicts_replayed_total",
		"Verdicts republished from the write-ahead journal without re-running the bank (startup replay or live redelivery)",
		nil, nil,
	)
	interruptedDesc = prometheus.NewDesc(
		"cine_worker_bank_interrupted_total",
		"Bank operations interrupted by a crash (BEGIN without VERDICT in the journal)",
		nil, nil,
	)
	uptimeDesc = prometheus.NewDesc(
		"cine_worker_uptime_seconds",
		"Seconds since worker start",
		nil, nil,
	)
)

func (c *statsCollector) Describe(ch chan<- *prometheus.Desc) {
	ch <- verdictsDesc
	ch <- refundsDesc
	ch <- partialsDesc
	ch <- transfersDesc
	ch <- reseatsDesc
	ch <- extendsDesc
	ch <- receivedDesc
	ch <- errorsDesc
	ch <- replayedDesc
	ch <- interruptedDesc
	ch <- uptimeDesc
}

func (c *statsCollector) Collect(ch chan<- prometheus.Metric) {
	ch <- prometheus.MustNewConstMetric(verdictsDesc, prometheus.CounterValue, float64(c.st.Confirmed.Load()), "confirmed")
	ch <- prometheus.MustNewConstMetric(verdictsDesc, prometheus.CounterValue, float64(c.st.Failed.Load()), "failed")
	ch <- prometheus.MustNewConstMetric(verdictsDesc, prometheus.CounterValue, float64(c.st.Expired.Load()), "expired")
	ch <- prometheus.MustNewConstMetric(refundsDesc, prometheus.CounterValue, float64(c.st.Refunds.Load()), "done")
	ch <- prometheus.MustNewConstMetric(refundsDesc, prometheus.CounterValue, float64(c.st.RefundFailed.Load()), "failed")
	ch <- prometheus.MustNewConstMetric(partialsDesc, prometheus.CounterValue, float64(c.st.PartialRefunds.Load()), "done")
	ch <- prometheus.MustNewConstMetric(partialsDesc, prometheus.CounterValue, float64(c.st.PartialFailed.Load()), "failed")
	ch <- prometheus.MustNewConstMetric(transfersDesc, prometheus.CounterValue, float64(c.st.Transfers.Load()), "done")
	ch <- prometheus.MustNewConstMetric(transfersDesc, prometheus.CounterValue, float64(c.st.TransferFailed.Load()), "failed")
	ch <- prometheus.MustNewConstMetric(reseatsDesc, prometheus.CounterValue, float64(c.st.Reseats.Load()), "done")
	ch <- prometheus.MustNewConstMetric(extendsDesc, prometheus.CounterValue, float64(c.st.Extends.Load()), "done")
	ch <- prometheus.MustNewConstMetric(extendsDesc, prometheus.CounterValue, float64(c.st.ExtendFailed.Load()), "failed")
	ch <- prometheus.MustNewConstMetric(receivedDesc, prometheus.CounterValue, float64(c.st.Received.Load()))
	ch <- prometheus.MustNewConstMetric(errorsDesc, prometheus.CounterValue, float64(c.st.Errors.Load()))
	ch <- prometheus.MustNewConstMetric(replayedDesc, prometheus.CounterValue, float64(c.st.Replayed.Load()))
	ch <- prometheus.MustNewConstMetric(interruptedDesc, prometheus.CounterValue, float64(c.st.Interrupted.Load()))
	ch <- prometheus.MustNewConstMetric(uptimeDesc, prometheus.GaugeValue, time.Since(c.st.StartedAt).Seconds())
}

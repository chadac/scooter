// Claims a host for conversations whose notifications or deadlines wait with none.
package main

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// notifyWakeEvery paces the sweep; agent-host's own pump runs every 2s.
var notifyWakeEvery = 5 * time.Second

// Waiting is a conversation with notification work and its host, "" when none.
type Waiting struct {
	ConvID string
	Pod    string
}

// WaitingStore lists conversations with an undelivered wake notification or a due deadline.
type WaitingStore interface {
	Waiting(ctx context.Context, nowMs int64) ([]Waiting, error)
}

// PgWaitingStore reads agent-host's notification tables beside the conversations row.
type PgWaitingStore struct {
	pool *pgxpool.Pool
}

const waitingSQL = `
	SELECT c.id, COALESCE(c.host_pod, '')
	  FROM conversations c
	 WHERE c.id IN (
	         SELECT conversation_id FROM conversation_notifications
	          WHERE delivered_at IS NULL AND delivery = 'wake'
	         UNION
	         SELECT conversation_id FROM conversation_subscriptions
	          WHERE deadline_at <= $1)
	   AND c.phase IS DISTINCT FROM 'Failed'
	 LIMIT 500`

func (s *PgWaitingStore) Waiting(ctx context.Context, nowMs int64) ([]Waiting, error) {
	rows, err := s.pool.Query(ctx, waitingSQL, nowMs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Waiting
	for rows.Next() {
		var w Waiting
		if err := rows.Scan(&w.ConvID, &w.Pod); err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// wakeWaiting claims a host for each waiting conversation that has no live one.
func wakeWaiting(ctx context.Context, store WaitingStore, pods PodSet, a *Assigner) {
	log := logger("notify-wake")
	waiting, err := store.Waiting(ctx, time.Now().UnixMilli())
	if err != nil {
		log.Warn("listing conversations with waiting notifications failed", errAttr(err))
		return
	}
	for _, w := range waiting {
		if _, live := pods.IP(w.Pod); w.Pod != "" && live {
			continue // its host delivers them
		}
		// The same claim a user's message makes; the new host's pump delivers.
		if _, _, _, err := a.Resolve(ctx, w.ConvID); err != nil {
			log.Warn("claiming a host for waiting notifications failed", convAttr(w.ConvID), errAttr(err))
			continue
		}
		log.Info("claimed a host for waiting notifications", convAttr(w.ConvID))
	}
}

func runNotifyWake(ctx context.Context, store WaitingStore, pods PodSet, a *Assigner) {
	t := time.NewTicker(notifyWakeEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			wakeWaiting(ctx, store, pods, a)
		}
	}
}

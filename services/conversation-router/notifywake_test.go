package main

import (
	"context"
	"testing"
)

type fakeWaiting []Waiting

func (f fakeWaiting) Waiting(context.Context, int64) ([]Waiting, error) { return f, nil }

func TestWakeWaitingClaimsOnlyHostless(t *testing.T) {
	s := newMemStore("hostless", "dead-host", "live-host")
	s.suspend("hostless")
	s.set("dead-host", "gone")
	s.set("live-host", "a")
	p := pods("a", "10.0.0.1")
	a := NewAssigner(s, p)
	waiting := fakeWaiting{{ConvID: "hostless"}, {ConvID: "dead-host", Pod: "gone"}, {ConvID: "live-host", Pod: "a"}}

	wakeWaiting(context.Background(), waiting, p, a)

	for _, id := range []string{"hostless", "dead-host", "live-host"} {
		if got := s.rows[id].Pod; got != "a" {
			t.Errorf("%s: host %q, want a", id, got)
		}
	}
	if n := s.claims.Load(); n != 2 {
		t.Errorf("claims = %d, want 2 (the live host is left alone)", n)
	}
}

func TestPgWaitingListsWakeNotificationsAndDueDeadlines(t *testing.T) {
	pool := startPG(t)
	ctx := context.Background()
	for _, id := range []string{"wake", "inbox", "delivered", "due", "later"} {
		insertConv(t, pool, id, "", "")
	}
	setHost(t, pool, "wake", "pod-a")
	note := `INSERT INTO conversation_notifications (conversation_id, topic, source, resource, title, body, delivery, created_at, delivered_at)
	         VALUES ($1, 'job.exited', 'job', 'job:j1', 't', 'b', $2, 0, $3)`
	sub := `INSERT INTO conversation_subscriptions (id, conversation_id, topic, resource, kind, delivery, created_by, created_at, deadline_at)
	        VALUES ($1, $1, 'job.exited', 'job:j1', 'linked', 'inbox', 'agent', 0, $2)`
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{note, []any{"wake", "wake", nil}},
		{note, []any{"inbox", "inbox", nil}},
		{note, []any{"delivered", "wake", int64(5)}},
		{sub, []any{"due", int64(1_000)}},
		{sub, []any{"later", int64(9_000)}},
	} {
		if _, err := pool.Exec(ctx, q.sql, q.args...); err != nil {
			t.Fatal(err)
		}
	}
	got, err := (&PgWaitingStore{pool: pool}).Waiting(ctx, 2_000)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"wake": "pod-a", "due": ""}
	if len(got) != len(want) {
		t.Fatalf("waiting = %+v, want %v", got, want)
	}
	for _, w := range got {
		if pod, ok := want[w.ConvID]; !ok || pod != w.Pod {
			t.Errorf("unexpected %+v", w)
		}
	}
}

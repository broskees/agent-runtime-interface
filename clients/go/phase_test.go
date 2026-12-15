// An assistant message's optional phase survives this client the way a relaying host uses it: each
// ari/event is decoded from the driver's stream into AriEvent, then encoded again with json.Marshal
// and passed on. A phase, a patch that clears one with null, a phase value this client does not know
// and an old payload with no phase all go back on the wire exactly as they came.

package ari

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
)

// relayed streams one ari/event per body through the client and returns each event as the client
// decoded it and as json.Marshal encodes it again.
func relayed(t *testing.T, bodies []string) ([]AriEvent, [][]byte) {
	t.Helper()
	client, driver := initialized(t, NewMemoryHost())
	type subscribed struct {
		stream *Stream[AriEvent]
		err    error
	}
	got := make(chan subscribed, 1)
	go func() {
		stream, err := client.SessionEvents(context.Background(), SessionEventsParams{SessionID: "s-1"})
		got <- subscribed{stream, err}
	}()
	request := driver.read()
	if request["method"] != "session/events" {
		t.Fatalf("request: %v", request)
	}
	frames := []any{map[string]any{"jsonrpc": "2.0", "id": request["id"], "result": map[string]any{"streamId": "d1"}}}
	for index, body := range bodies {
		frames = append(frames, map[string]any{"jsonrpc": "2.0", "method": "ari/event", "params": map[string]any{"streamId": "d1", "event": json.RawMessage(phaseEvent(index+1, body))}})
	}
	frames = append(frames, map[string]any{"jsonrpc": "2.0", "method": "stream/end", "params": map[string]any{"streamId": "d1"}})
	driver.write(frames...)
	result := <-got
	if result.err != nil {
		t.Fatal("session/events:", result.err)
	}
	var events []AriEvent
	var encoded [][]byte
	for event := range result.stream.C {
		raw, err := json.Marshal(event)
		if err != nil {
			t.Fatal("re-encoding an event:", err)
		}
		events = append(events, event)
		encoded = append(encoded, raw)
	}
	if err := result.stream.Err(); err != nil {
		t.Fatal("the stream failed:", err)
	}
	if len(events) != len(bodies) {
		t.Fatalf("got %d events, sent %d", len(events), len(bodies))
	}
	return events, encoded
}

func phaseEvent(seq int, body string) string {
	envelope, _ := json.Marshal(map[string]any{"seq": seq, "at": "2026-12-14T00:00:00.000Z", "sessionId": "s-1", "threadId": "th-1", "turnId": "t-1", "body": json.RawMessage(body)})
	return string(envelope)
}

func sameJSON(t *testing.T, label string, got []byte, want string) {
	t.Helper()
	var gotValue, wantValue any
	if err := json.Unmarshal(got, &gotValue); err != nil {
		t.Fatalf("%s: %v", label, err)
	}
	if err := json.Unmarshal([]byte(want), &wantValue); err != nil {
		t.Fatalf("%s: %v", label, err)
	}
	if !reflect.DeepEqual(gotValue, wantValue) {
		t.Fatalf("%s changed on the way through:\n got: %s\nwant: %s", label, got, want)
	}
}

// The events of one Codex turn as the codex driver sends them, plus a patch that clears a phase, a
// phase from a newer ARI, and an old payload with no phase. Each is an exact example a host relays.
var phaseBodies = []struct {
	label string
	body  string
}{
	{"an opening upsert with commentary", `{"type":"item.upsert","item":{"id":"i-1","kind":"assistant_message","native":{"id":"msg_1","strength":"strong"},"status":"running","turnId":"t-1","text":"","phase":"commentary"}}`},
	{"a delta of that message", `{"type":"item.delta","itemId":"i-1","field":"text","chunk":"Reading the test."}`},
	{"the settling upsert with commentary", `{"type":"item.upsert","item":{"id":"i-1","kind":"assistant_message","native":{"id":"msg_1","strength":"strong"},"status":"completed","turnId":"t-1","text":"Reading the test.","phase":"commentary"}}`},
	{"a partial answer", `{"type":"item.upsert","item":{"id":"i-2","kind":"assistant_message","native":{"id":"msg_2","strength":"strong"},"status":"completed","turnId":"t-1","text":"So far so good.","phase":"partial_answer"}}`},
	{"a final answer", `{"type":"item.upsert","item":{"id":"i-3","kind":"assistant_message","native":{"id":"msg_3","strength":"strong"},"status":"completed","turnId":"t-1","text":"Done.","phase":"final_answer"}}`},
	{"a patch that clears a phase", `{"type":"item.upsert","item":{"id":"i-4","status":"completed","phase":null}}`},
	{"a phase this client does not know", `{"type":"item.upsert","item":{"id":"i-5","kind":"assistant_message","native":{"id":"msg_5","strength":"strong"},"status":"completed","text":"Later.","phase":"x_newer_phase"}}`},
	{"an old payload with no phase", `{"type":"item.upsert","item":{"id":"i-6","kind":"assistant_message","native":{"id":"msg_6","strength":"strong"},"status":"completed","turnId":"t-1","text":"Old."}}`},
}

func TestAPhasedEventDecodesAndEncodesBackUnchangedAsARelayingHostDoes(t *testing.T) {
	bodies := make([]string, len(phaseBodies))
	for index, each := range phaseBodies {
		bodies[index] = each.body
	}
	events, encoded := relayed(t, bodies)
	for index, each := range phaseBodies {
		sameJSON(t, each.label, encoded[index], phaseEvent(index+1, each.body))
		if _, unrecognized := events[index].Body.Value.(*UnrecognizedAriEventBody); unrecognized {
			t.Fatalf("%s: decoded as an unrecognized event, not its own variant", each.label)
		}
	}
	phase := func(index int) Nullable[AssistantPhase] {
		t.Helper()
		upsert, ok := events[index].Body.Value.(*ItemUpsertBody)
		if !ok {
			t.Fatalf("%s: decoded as %T", phaseBodies[index].label, events[index].Body.Value)
		}
		return upsert.Item.Phase
	}
	for index, want := range map[int]AssistantPhase{0: AssistantPhaseCommentary, 2: AssistantPhaseCommentary, 3: AssistantPhasePartialAnswer, 4: AssistantPhaseFinalAnswer} {
		if got := phase(index); got != Some(want) || !got.Value.Recognized() {
			t.Fatalf("%s: phase %+v, want %q", phaseBodies[index].label, got, want)
		}
	}
	if got := phase(5); got != None[AssistantPhase]() {
		t.Fatalf("a patch that clears a phase: %+v, want null", got)
	}
	if got := phase(6); !got.Set || got.Null || got.Value != "x_newer_phase" || got.Value.Recognized() {
		t.Fatalf("an unknown phase is kept as it came and not recognized: %+v", got)
	}
	if got := phase(7); got.Set {
		t.Fatalf("an old payload has no phase: %+v", got)
	}
}

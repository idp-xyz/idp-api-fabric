// Package outbox announces the changes of Developer Access.
package outbox

import (
	"context"
	"encoding/json"
	"time"

	"go.idp.xyz/idp-bento-go/eventing"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

type Events struct {
	writer eventing.OutboxWriter
	ids    ports.Identifiers
}

func NewEvents(writer eventing.OutboxWriter, ids ports.Identifiers) *Events {
	return &Events{writer: writer, ids: ids}
}

// subjects name an aggregate in the subject of an event.
var subjects = map[string]string{
	"ConsumerApplication": "consumer_application", "AccessGrant": "access_grant", "Announcement": "announcement",
}

// Publish writes the event of a change. It names what changed and carries
// none of its texts. A consumer application belongs to no product, so its own
// events are scoped to it.
func (e *Events) Publish(ctx context.Context, event ports.Event) error {
	const version = 1
	scope := event.ProductID
	if scope == "" {
		scope = event.AggregateID
	}
	eventID := e.ids.NewID()
	payload, err := json.Marshal(struct {
		EventID          string    `json:"event_id"`
		SchemaVersion    int       `json:"schema_version"`
		OccurredAt       time.Time `json:"occurred_at"`
		CorrelationID    string    `json:"correlation_id"`
		ProductID        string    `json:"product_id,omitempty"`
		AggregateID      string    `json:"aggregate_id"`
		AggregateVersion int64     `json:"aggregate_version"`
		AssetID          string    `json:"api_asset_id,omitempty"`
		ConsumerID       string    `json:"consumer_id,omitempty"`
	}{eventID, version, event.At, event.CorrelationID, event.ProductID, event.AggregateID, event.Version,
		event.AssetID, event.ConsumerID})
	if err != nil {
		return err
	}
	return e.writer.Enqueue(ctx, eventing.Envelope{
		SpecVersion: eventing.SpecVersion, ID: eventing.EventID(eventID), Source: "idp-api-fabric/developeraccess",
		Type: eventing.EventType("fabric.developeraccess." + event.Type), Version: version, Scope: scope,
		Subject: subjects[event.Aggregate] + "/" + event.AggregateID, PartitionKey: scope,
		OccurredAt: event.At, RecordedAt: event.At,
		CorrelationID: event.CorrelationID, ContentType: eventing.JSONContentType, Payload: payload,
	})
}

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/platform/db"
	"go.idp.xyz/idp-api-fabric/internal/platform/ids"
	governancedb "go.idp.xyz/idp-api-fabric/internal/productgovernance/adapters/postgres"
	"go.idp.xyz/idp-api-fabric/internal/publication/adapters/gatewayclient"
	publicationdb "go.idp.xyz/idp-api-fabric/internal/publication/adapters/postgres"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
)

// gatewayDelivery is the delivery of gateway route targets, configured from
// the environment, or nil when IDP_FABRIC_GATEWAYS is not set.
//
// IDP_FABRIC_GATEWAYS is a JSON object of the gateway endpoints by the key a
// target names: {"wanb-test": {"url": "https://…", "server_name": "…",
// "ca_file": "/…/ca.pem"}}. IDP_FABRIC_GATEWAY_CLIENT_CERT and
// IDP_FABRIC_GATEWAY_CLIENT_KEY are the files of the workload certificate the
// worker presents; the key is readable by the worker alone.
func gatewayDelivery(database *db.Database, logger *slog.Logger) (*publication.GatewayDelivery, error) {
	configured := os.Getenv("IDP_FABRIC_GATEWAYS")
	if configured == "" {
		return nil, nil
	}
	var endpoints map[string]gatewayclient.Endpoint
	if err := json.Unmarshal([]byte(configured), &endpoints); err != nil || len(endpoints) == 0 {
		return nil, errors.New("IDP_FABRIC_GATEWAYS is not a JSON object of gateway endpoints by key")
	}
	client, err := gatewayclient.New(gatewayclient.Config{
		Endpoints: endpoints,
		CertFile:  os.Getenv("IDP_FABRIC_GATEWAY_CLIENT_CERT"), KeyFile: os.Getenv("IDP_FABRIC_GATEWAY_CLIENT_KEY"),
	})
	if err != nil {
		return nil, fmt.Errorf("gateway delivery: %w", err)
	}
	return publication.NewGatewayDelivery(publication.GatewayDeliveryDependencies{
		Transactions: governancedb.NewTransactions(database.WithinTransaction),
		Queue:        publicationdb.NewGatewayStore(database.Framework),
		Client:       client, Clock: systemClock{}, IDs: ids.UUIDs{}, Log: logger,
	})
}

// systemClock is the clock of the machine.
type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now() }

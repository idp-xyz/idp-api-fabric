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

// gatewayWork is the delivery of gateway route targets and the reading of
// ingress targets, configured from the environment, or nil when
// IDP_FABRIC_GATEWAYS is not set.
//
// IDP_FABRIC_GATEWAYS is a JSON object of the gateway endpoints by the key a
// target names: {"wanb-test": {"url": "https://…", "server_name": "…",
// "ca_file": "/…/ca.pem"}}. IDP_FABRIC_GATEWAY_CLIENT_CERT and
// IDP_FABRIC_GATEWAY_CLIENT_KEY are the files of the workload certificate the
// worker presents; the key is readable by the worker alone.
func gatewayWork(database *db.Database, logger *slog.Logger) (*publication.GatewayDelivery, *publication.IngressReader, error) {
	configured := os.Getenv("IDP_FABRIC_GATEWAYS")
	if configured == "" {
		return nil, nil, nil
	}
	var endpoints map[string]gatewayclient.Endpoint
	if err := json.Unmarshal([]byte(configured), &endpoints); err != nil || len(endpoints) == 0 {
		return nil, nil, errors.New("IDP_FABRIC_GATEWAYS is not a JSON object of gateway endpoints by key")
	}
	client, err := gatewayclient.New(gatewayclient.Config{
		Endpoints: endpoints,
		CertFile:  os.Getenv("IDP_FABRIC_GATEWAY_CLIENT_CERT"), KeyFile: os.Getenv("IDP_FABRIC_GATEWAY_CLIENT_KEY"),
	})
	if err != nil {
		return nil, nil, fmt.Errorf("gateway delivery: %w", err)
	}
	transactions := governancedb.NewTransactions(database.WithinTransaction)
	store := publicationdb.NewGatewayStore(database.Framework)
	delivery, err := publication.NewGatewayDelivery(publication.GatewayDeliveryDependencies{
		Transactions: transactions, Queue: store, Client: client, Clock: systemClock{}, IDs: ids.UUIDs{}, Log: logger,
	})
	if err != nil {
		return nil, nil, err
	}
	reader, err := publication.NewIngressReader(publication.IngressReaderDependencies{
		Transactions: transactions, Store: store, Client: client, Clock: systemClock{}, Log: logger,
	})
	return delivery, reader, err
}

// systemClock is the clock of the machine.
type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now() }

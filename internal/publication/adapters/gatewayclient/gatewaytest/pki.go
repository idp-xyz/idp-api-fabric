// Package gatewaytest is the gateway as the tests of Fabric see it: a PKI of
// the test, and an ingress endpoint that keeps to the contract of route sets
// over mutual TLS. It is imported by tests only.
package gatewaytest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/adapters/gatewayclient"
)

// Identity is the workload identity the endpoint knows Fabric by.
const Identity = "spiffe://idp.test/fabric/publisher"

const serverName = "gateway-fabric.idp.test"

// Serve runs each handler as a gateway endpoint and returns the client of the
// worker configured for them by their keys, whose certificate carries the
// identity given.
func Serve(t *testing.T, identity string, handlers map[string]http.Handler) *gatewayclient.Client {
	t.Helper()
	dir := t.TempDir()
	now := time.Now()
	issue := func(template, ca *x509.Certificate, caKey *ecdsa.PrivateKey) ([]byte, *ecdsa.PrivateKey) {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if ca == nil {
			ca, caKey = template, key
		}
		template.NotBefore, template.NotAfter = now.Add(-time.Hour), now.Add(time.Hour)
		der, err := x509.CreateCertificate(rand.Reader, template, ca, &key.PublicKey, caKey)
		if err != nil {
			t.Fatal(err)
		}
		return der, key
	}
	caDER, caKey := issue(&x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test CA"},
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}, nil, nil)
	ca, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatal(err)
	}
	serverDER, serverKey := issue(&x509.Certificate{SerialNumber: big.NewInt(2), DNSNames: []string{serverName},
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}, ca, caKey)
	uri, err := url.Parse(identity)
	if err != nil {
		t.Fatal(err)
	}
	clientDER, clientKey := issue(&x509.Certificate{SerialNumber: big.NewInt(3), URIs: []*url.URL{uri},
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}, ca, caKey)
	write := func(name, kind string, der []byte) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: der}), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	keyDER, err := x509.MarshalECPrivateKey(clientKey)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	caFile := write("ca.pem", "CERTIFICATE", caDER)
	config := gatewayclient.Config{
		Endpoints: map[string]gatewayclient.Endpoint{},
		CertFile:  write("client.pem", "CERTIFICATE", clientDER), KeyFile: write("client-key.pem", "EC PRIVATE KEY", keyDER),
	}
	for key, handler := range handlers {
		server := httptest.NewUnstartedServer(handler)
		server.TLS = &tls.Config{
			Certificates: []tls.Certificate{{Certificate: [][]byte{serverDER}, PrivateKey: serverKey}},
			ClientAuth:   tls.RequireAndVerifyClientCert, ClientCAs: roots, MinVersion: tls.VersionTLS13,
		}
		server.StartTLS()
		t.Cleanup(server.Close)
		config.Endpoints[key] = gatewayclient.Endpoint{URL: server.URL, ServerName: serverName, CAFile: caFile}
	}
	client, err := gatewayclient.New(config)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

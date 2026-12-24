// Package gatewayclient hands route publication intents to the gateway-fabric
// endpoints of the egress gateway and reads their status, over mutual TLS
// (ADR-0009 §6; gateway ADR-0020 recommended decisions 2 and 5).
//
// The endpoints are named in the deployment configuration of the worker, not
// in the database: the address, the server name the endpoint presents and the
// CA that issues it. The server is verified against that CA only, never the
// system roots. The worker presents one workload certificate to every
// endpoint, read from its files again for every new connection, so that a
// rotated certificate is used without a restart. No proxy is used and no
// redirect is followed.
package gatewayclient

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
)

// The time the gateway takes to answer: it compiles and validates the pool
// before it answers a submission. These are the times of the gateway's own
// loopback client, not limits the gateway promised (ADR-0009 question 12).
const (
	SubmitTimeout = 60 * time.Second
	StatusTimeout = 10 * time.Second
	// The excerpt is read from a file the gateway has at hand.
	ExcerptTimeout = 5 * time.Second
	maxExcerpt     = 1 << 20
	maxAnswer      = 64 << 10
	// A refused set of routes lists up to a hundred of them with their paths.
	maxSetAnswer = 1 << 20
)

// Endpoint is one gateway-fabric process.
type Endpoint struct {
	URL        string `json:"url"`
	ServerName string `json:"server_name"`
	CAFile     string `json:"ca_file"`
}

// Config is the endpoints by gateway key, and the files of the certificate and
// private key the worker presents.
type Config struct {
	Endpoints map[string]Endpoint
	CertFile  string
	KeyFile   string
}

// ErrUnknownGateway says no endpoint of the deployment has the key a target
// names.
var ErrUnknownGateway = errors.New("no gateway endpoint is configured under the key")

type endpoint struct {
	base   *url.URL
	client *http.Client
}

type Client struct{ endpoints map[string]endpoint }

func New(config Config) (*Client, error) {
	if config.CertFile == "" || config.KeyFile == "" {
		return nil, errors.New("gateway delivery needs the files of the workload certificate and its private key")
	}
	if _, err := tls.LoadX509KeyPair(config.CertFile, config.KeyFile); err != nil {
		return nil, fmt.Errorf("read the workload certificate: %w", err)
	}
	clientCertificate := func(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
		certificate, err := tls.LoadX509KeyPair(config.CertFile, config.KeyFile)
		if err != nil {
			return nil, fmt.Errorf("read the workload certificate: %w", err)
		}
		return &certificate, nil
	}
	endpoints := make(map[string]endpoint, len(config.Endpoints))
	for key, given := range config.Endpoints {
		base, err := url.Parse(given.URL)
		if err != nil || base.Scheme != "https" || base.Host == "" || base.User != nil || base.RawQuery != "" || base.Fragment != "" {
			return nil, fmt.Errorf("gateway endpoint %q: the URL is an https URL with a host and nothing else", key)
		}
		if given.ServerName == "" {
			return nil, fmt.Errorf("gateway endpoint %q: the server name is required", key)
		}
		pem, err := os.ReadFile(given.CAFile)
		if err != nil {
			return nil, fmt.Errorf("gateway endpoint %q: read the CA: %w", key, err)
		}
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("gateway endpoint %q: the CA file holds no certificate", key)
		}
		transport := &http.Transport{
			Proxy: nil,
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS13, RootCAs: roots, ServerName: given.ServerName,
				GetClientCertificate: clientCertificate,
			},
			ForceAttemptHTTP2:     true,
			MaxIdleConnsPerHost:   2,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: SubmitTimeout,
		}
		endpoints[key] = endpoint{base: base, client: &http.Client{
			Transport:     transport,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}}
	}
	return &Client{endpoints: endpoints}, nil
}

func (c *Client) endpoint(key string) (endpoint, error) {
	found, ok := c.endpoints[key]
	if !ok {
		return endpoint{}, fmt.Errorf("%w %q", ErrUnknownGateway, key)
	}
	return found, nil
}

// answer is the body of every answer of gateway-fabric: the state of a
// submission it took, or the error and reason of one it did not.
type answer struct {
	IntentID       string `json:"intent_id"`
	ReleaseRef     string `json:"release_ref"`
	State          string `json:"state"`
	DesiredDigest  string `json:"desired_digest"`
	ObservedDigest string `json:"observed_digest"`
	Error          string `json:"error"`
	Reason         string `json:"reason"`
}

// exchange is one request and its answer: the status, and the body where it
// says it is JSON, read up to limit bytes.
func (c *Client) exchange(ctx context.Context, key, method, path string, body []byte, timeout time.Duration, limit int64) (int, []byte, error) {
	target, err := c.endpoint(key)
	if err != nil {
		return 0, nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var payload io.Reader = http.NoBody
	if body != nil {
		payload = bytes.NewReader(body)
	}
	request, err := http.NewRequestWithContext(ctx, method, target.base.JoinPath(path).String(), payload)
	if err != nil {
		return 0, nil, err
	}
	request.Header.Set("Accept", "application/json")
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := target.client.Do(request)
	if err != nil {
		return 0, nil, err
	}
	defer response.Body.Close()
	read, err := io.ReadAll(io.LimitReader(response.Body, limit))
	if err != nil {
		return 0, nil, err
	}
	if !strings.HasPrefix(response.Header.Get("Content-Type"), "application/json") {
		read = nil
	}
	return response.StatusCode, read, nil
}

func (c *Client) do(ctx context.Context, key, method, path string, body []byte, timeout time.Duration) (int, answer, error) {
	status, read, err := c.exchange(ctx, key, method, path, body, timeout, maxAnswer)
	var given answer
	// An answer that is not the JSON gateway-fabric writes keeps its status,
	// without a reason.
	_ = json.Unmarshal(read, &given)
	return status, given, err
}

// Submit posts the envelope. An answer is whatever status came back, with the
// reason word of a refusal; no answer is an error.
func (c *Client) Submit(ctx context.Context, key string, body []byte) (domain.SubmitAnswer, error) {
	status, given, err := c.do(ctx, key, http.MethodPost, "/v1/route-intents", body, SubmitTimeout)
	if err != nil {
		return domain.SubmitAnswer{}, err
	}
	return domain.SubmitAnswer{Status: status, Reason: given.Reason, State: given.State}, nil
}

// Status reads the status the gateway gives the intent: its latest submission
// that was not superseded.
func (c *Client) Status(ctx context.Context, key, intentID string) (domain.StatusRead, error) {
	status, given, err := c.do(ctx, key, http.MethodGet, "/v1/route-intents/"+url.PathEscape(intentID)+"/status", nil, StatusTimeout)
	if err != nil {
		return domain.StatusRead{}, err
	}
	read := domain.StatusRead{HTTPStatus: status}
	if status == http.StatusOK {
		read.State, read.ReleaseRef = given.State, given.ReleaseRef
		read.DesiredDigest, read.ObservedDigest = given.DesiredDigest, given.ObservedDigest
	}
	return read, nil
}

// SubmitSet posts the set of routes of a backend of an ingress pool.
func (c *Client) SubmitSet(ctx context.Context, key, backendKey string, body []byte) (domain.SubmitAnswer, error) {
	status, read, err := c.exchange(ctx, key, http.MethodPost, "/v1/route-sets/"+url.PathEscape(backendKey), body,
		SubmitTimeout, maxSetAnswer)
	if err != nil {
		return domain.SubmitAnswer{}, err
	}
	var given struct {
		Reason       string                `json:"reason"`
		State        string                `json:"state"`
		Problems     []domain.RouteProblem `json:"problems"`
		ProblemCount int                   `json:"problem_count"`
	}
	_ = json.Unmarshal(read, &given)
	return domain.SubmitAnswer{
		Status: status, Reason: given.Reason, State: given.State, Problems: given.Problems, ProblemCount: given.ProblemCount,
	}, nil
}

// SetStatus reads what the gateway says of a backend. An answer of 200 that
// does not say the generation and what is served is no read.
func (c *Client) SetStatus(ctx context.Context, key, backendKey string) (domain.RouteSetStatus, error) {
	status, read, err := c.exchange(ctx, key, http.MethodGet, "/v1/route-sets/"+url.PathEscape(backendKey)+"/status", nil,
		StatusTimeout, maxAnswer)
	if err != nil || status != http.StatusOK {
		return domain.RouteSetStatus{HTTPStatus: status}, err
	}
	var given struct {
		BackendKey string `json:"backend_key"`
		Generation *int64 `json:"generation"`
		Serving    *struct {
			Source     string `json:"source"`
			ReleaseRef string `json:"release_ref"`
			RouteCount int    `json:"route_count"`
		} `json:"serving"`
		Latest *struct {
			IdempotencyKey string `json:"idempotency_key"`
			ReleaseRef     string `json:"release_ref"`
			State          string `json:"state"`
			DesiredDigest  string `json:"desired_digest"`
			ObservedDigest string `json:"observed_digest"`
		} `json:"latest"`
	}
	if err := json.Unmarshal(read, &given); err != nil {
		return domain.RouteSetStatus{}, fmt.Errorf("read the status of a backend: %w", err)
	}
	if given.BackendKey != backendKey || given.Generation == nil || *given.Generation < 0 || given.Serving == nil ||
		(given.Serving.Source != domain.ServingHandwritten && given.Serving.Source != domain.ServingFabric &&
			given.Serving.Source != domain.ServingNone) || given.Serving.RouteCount < 0 {
		return domain.RouteSetStatus{}, errors.New("read the status of a backend: the answer is not one of the backend")
	}
	result := domain.RouteSetStatus{
		HTTPStatus: status, Generation: *given.Generation,
		Serving: domain.GatewayServing{Source: given.Serving.Source, ReleaseRef: given.Serving.ReleaseRef, RouteCount: given.Serving.RouteCount},
	}
	if latest := given.Latest; latest != nil {
		result.Latest = &domain.GatewayLatest{
			IdempotencyKey: latest.IdempotencyKey, ReleaseRef: latest.ReleaseRef, State: latest.State,
			DesiredDigest: latest.DesiredDigest, ObservedDigest: latest.ObservedDigest,
		}
	}
	return result, nil
}

// ReadIngressTarget reads the excerpt the gateway makes of its ingress pool and
// the generation of the pool. The excerpt is held to what a target of the key
// is registered by. An error that is neither ErrExcerptUnsupported nor
// ErrExcerptInvalid says the gateway was not reached.
func (c *Client) ReadIngressTarget(ctx context.Context, key string) (domain.IngressReading, error) {
	status, read, err := c.exchange(ctx, key, http.MethodGet, "/v1/ingress-target", nil, ExcerptTimeout, maxExcerpt+1)
	switch {
	case err != nil:
		return domain.IngressReading{}, err
	case status == http.StatusNotFound:
		return domain.IngressReading{}, domain.ErrExcerptUnsupported
	case status >= http.StatusInternalServerError:
		return domain.IngressReading{}, fmt.Errorf("read the excerpt of the pool: the gateway answered %d", status)
	case status != http.StatusOK || len(read) > maxExcerpt:
		return domain.IngressReading{}, domain.ErrExcerptInvalid
	}
	var given struct {
		Generation *int64 `json:"generation"`
		Target     *struct {
			Format string `json:"format"`
			domain.IngressExcerpt
		} `json:"target"`
	}
	decoder := json.NewDecoder(bytes.NewReader(read))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&given); err != nil {
		return domain.IngressReading{}, domain.ErrExcerptInvalid
	}
	if _, err := decoder.Token(); err != io.EOF || given.Generation == nil || *given.Generation < 0 ||
		given.Target == nil || given.Target.Format != domain.IngressExcerptFormat {
		return domain.IngressReading{}, domain.ErrExcerptInvalid
	}
	excerpt := given.Target.IngressExcerpt
	// The lists of a backend are always written, empty or not.
	for _, b := range excerpt.Backends {
		if b.Methods == nil || b.Handwritten == nil {
			return domain.IngressReading{}, domain.ErrExcerptInvalid
		}
	}
	if err := domain.ValidateIngressTarget(excerpt.Target(key)); err != nil {
		return domain.IngressReading{}, domain.ErrExcerptInvalid
	}
	return domain.IngressReading{Excerpt: &excerpt, Generation: *given.Generation}, nil
}

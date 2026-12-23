// Package application holds the Developer Access use cases: the registry of
// consumer applications, their access to APIs, the announcements of an API
// and its changelog (ADR-0014 §5). A use case owns its transaction and
// reaches infrastructure only through the ports of this context.
package application

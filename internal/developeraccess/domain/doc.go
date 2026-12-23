// Package domain is the Developer Access model (F03 §3.1, ADR-0014 §5):
// the applications that use APIs, their access to an API in an environment,
// the announcements of an API and who acknowledged them, and the order of the
// versions of a changelog.
//
// An approved AccessGrant records that an application uses an API. It is not
// a credential and not permission to call: runtime access is decided by the
// identity provider and the product's own gateway. No secret is stored here.
// Organizations of external developers are not modelled yet.
package domain

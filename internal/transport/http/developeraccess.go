package http

import (
	"context"
	"errors"
	"net/http"

	access "go.idp.xyz/idp-api-fabric/internal/developeraccess/application"
	accessdomain "go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	accessports "go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
	governanceports "go.idp.xyz/idp-api-fabric/internal/productgovernance/ports"
)

// DeveloperAccess are the use cases of Developer Access.
type DeveloperAccess interface {
	RegisterConsumer(context.Context, access.RegisterConsumer) (access.ConsumerView, error)
	GetConsumer(context.Context, access.GetConsumer) (access.ConsumerView, error)
	ChangeConsumer(context.Context, access.ChangeConsumer) (access.ConsumerView, error)
	ListConsumers(context.Context, access.ListConsumers) (access.ConsumerPage, error)
	RequestAccess(context.Context, access.RequestAccess) (access.GrantView, error)
	GetGrant(context.Context, access.GetGrant) (access.GrantView, error)
	ChangeGrant(context.Context, access.ChangeGrant) (access.GrantView, error)
	ListAssetGrants(context.Context, access.ListAssetGrants) (access.AssetGrantPage, error)
	ListMyGrants(context.Context, access.ListMyGrants) (access.GrantPage, error)
	ListRequests(context.Context, access.ListRequests) (access.RequestPage, error)
	Announce(context.Context, access.PublishAnnouncement) (access.AnnouncementView, error)
	ListAnnouncements(context.Context, access.ListAnnouncements) (access.AnnouncementPage, error)
	WithdrawAnnouncement(context.Context, access.WithdrawAnnouncement) (access.AnnouncementView, error)
	Acknowledge(context.Context, access.Acknowledge) (accessdomain.Acknowledgement, error)
	ListRecipients(context.Context, access.ListRecipients) (access.RecipientPage, error)
	ListUnread(context.Context, access.ListUnread) (access.UnreadPage, error)
	ListChangelog(context.Context, access.ListChangelog) (access.ChangelogPage, error)
}

// What Developer Access refuses.
const (
	CodeConsumerNotFound           = "CONSUMER_NOT_FOUND"
	CodeAccessGrantNotFound        = "ACCESS_GRANT_NOT_FOUND"
	CodeAnnouncementNotFound       = "ANNOUNCEMENT_NOT_FOUND"
	CodeAccessGrantExists          = "ACCESS_GRANT_EXISTS"
	CodeAccessGrantState           = "ACCESS_GRANT_STATE"
	CodeAssetRetired               = "ASSET_RETIRED"
	CodeAnnouncementWithdrawn      = "ANNOUNCEMENT_WITHDRAWN"
	CodeAcknowledgementNotExpected = "ACKNOWLEDGEMENT_NOT_EXPECTED"
	CodeConsumerSecretRejected     = "CONSUMER_SECRET_REJECTED"
	CodeAccessReasonRequired       = "REASON_REQUIRED"
)

// The lists of Developer Access, for their page tokens.
const (
	listOfConsumers     = "consumers"
	listOfAssetGrants   = "access-grants"
	listOfMyGrants      = "caller-access-grants"
	listOfRequests      = "access-requests"
	listOfAnnouncements = "announcements"
	listOfRecipients    = "announcement-recipients"
	listOfUnread        = "unread-announcements"
	listOfChangelog     = "changelog"
)

func accessRequest(ctx context.Context) (access.Request, error) {
	principal, correlationID, err := caller(ctx)
	return access.Request{Caller: accessdomain.Principal(principal), CorrelationID: correlationID}, err
}

func accessAssetRequest(ctx context.Context, product, asset string) (access.AssetRequest, error) {
	request, err := accessRequest(ctx)
	return access.AssetRequest{Request: request, ProductID: product, AssetID: asset}, err
}

func accessPaging(list string, size *PageSize, token *PageToken) (access.Paging, error) {
	pageSize, position, err := paging(list, size, token)
	if err != nil {
		return access.Paging{}, err
	}
	asked := access.Paging{Size: pageSize}
	if position != nil {
		asked.After = &accessports.Position{At: position.At, ID: position.ID}
	}
	return asked, nil
}

func accessToken(list string, next *accessports.Position) *NextPageToken {
	if next == nil {
		return nil
	}
	return nextPageToken(list, &governanceports.Position{At: next.At, ID: next.ID})
}

func principalDTO(p accessdomain.Principal) Principal {
	return Principal{Issuer: p.Issuer, Subject: p.Subject}
}

func optionalPrincipal(p accessdomain.Principal) *Principal {
	if p == (accessdomain.Principal{}) {
		return nil
	}
	shown := principalDTO(p)
	return &shown
}

func detailsOf(body ConsumerDetails) accessdomain.ConsumerDetails {
	details := accessdomain.ConsumerDetails{
		Name: body.Name, Contact: valueOf(body.Contact), Description: valueOf(body.Description), ClientID: valueOf(body.ClientID),
	}
	if body.Owner != nil {
		details.Owner = accessdomain.Principal{Issuer: body.Owner.Issuer, Subject: body.Owner.Subject}
	}
	return details
}

func consumerDTO(c access.ConsumerView) Consumer {
	return Consumer{
		ConsumerID: c.ID, Name: c.Name, Owner: principalDTO(c.Owner), Contact: c.Contact, Description: c.Description,
		ClientID: c.ClientID, Version: c.Version, CreatedAt: c.CreatedAt, CreatedBy: principalDTO(c.CreatedBy),
		UpdatedAt: c.UpdatedAt, MayEdit: c.MayEdit,
	}
}

func consumerSummary(c accessdomain.Consumer) ConsumerSummary {
	return ConsumerSummary{ConsumerID: c.ID, Name: c.Name, Owner: principalDTO(c.Owner), Contact: c.Contact, ClientID: c.ClientID}
}

func grantDTO(g access.GrantView) AccessGrant {
	actions := make([]AccessGrantAction, 0, len(g.Actions))
	for _, action := range g.Actions {
		actions = append(actions, AccessGrantAction(action))
	}
	shown := AccessGrant{
		GrantID: g.ID, ProductID: g.ProductID, ProductName: g.ProductName, APIAssetID: g.AssetID, AssetName: g.AssetName,
		Consumer: consumerSummary(g.Consumer), Environment: AccessEnvironment(g.Environment), Status: AccessGrantStatus(g.Status),
		Purpose: g.Purpose, Recorded: g.Recorded, Version: g.Version, RequestedAt: g.RequestedAt,
		RequestedBy: principalDTO(g.RequestedBy), Actions: actions,
		DecidedBy: optionalPrincipal(g.DecidedBy), DecisionNote: optionalString(g.DecisionNote),
		EndedBy: optionalPrincipal(g.EndedBy), EndReason: optionalString(g.EndReason),
	}
	if !g.DecidedAt.IsZero() {
		shown.DecidedAt = &g.DecidedAt
	}
	if !g.EndedAt.IsZero() {
		shown.EndedAt = &g.EndedAt
	}
	return shown
}

func grantsDTO(grants []access.GrantView) []AccessGrant {
	shown := make([]AccessGrant, 0, len(grants))
	for _, grant := range grants {
		shown = append(shown, grantDTO(grant))
	}
	return shown
}

func consumerNames(names []accessports.ConsumerName) []ConsumerName {
	shown := make([]ConsumerName, 0, len(names))
	for _, name := range names {
		shown = append(shown, ConsumerName{ConsumerID: name.ID, Name: name.Name})
	}
	return shown
}

func announcementDTO(a accessdomain.Announcement, current bool, awaiting []accessports.ConsumerName) Announcement {
	shown := Announcement{
		AnnouncementID: a.ID, ProductID: a.ProductID, APIAssetID: a.AssetID, Kind: AnnouncementKind(a.Kind),
		Title: a.Title, Body: a.Body, EffectiveOn: optionalString(a.EffectiveOn), Current: current,
		PublishedAt: a.PublishedAt, PublishedBy: principalDTO(a.PublishedBy), Awaiting: consumerNames(awaiting),
		WithdrawnBy: optionalPrincipal(a.WithdrawnBy), WithdrawalReason: optionalString(a.WithdrawalReason),
	}
	if !a.WithdrawnAt.IsZero() {
		shown.WithdrawnAt = &a.WithdrawnAt
	}
	return shown
}

func (o operations) RegisterConsumer(ctx context.Context, request RegisterConsumerRequestObject) (RegisterConsumerResponseObject, error) {
	base, err := accessRequest(ctx)
	if err != nil {
		return nil, err
	}
	consumer, err := o.developerAccess.RegisterConsumer(ctx, access.RegisterConsumer{
		Request: base, Key: request.Params.IdempotencyKey, Details: detailsOf(*request.Body),
	})
	if err != nil {
		return nil, err
	}
	return RegisterConsumer201JSONResponse{Body: consumerDTO(consumer), Headers: RegisterConsumer201ResponseHeaders{
		Location: "/v1/consumers/" + consumer.ID, ETag: entityTag(consumer.Version), CacheControl: noStore,
	}}, nil
}

func (o operations) GetConsumer(ctx context.Context, request GetConsumerRequestObject) (GetConsumerResponseObject, error) {
	base, err := accessRequest(ctx)
	if err != nil {
		return nil, err
	}
	consumer, err := o.developerAccess.GetConsumer(ctx, access.GetConsumer{Request: base, ConsumerID: request.ConsumerID})
	if err != nil {
		return nil, err
	}
	return GetConsumer200JSONResponse{Body: consumerDTO(consumer), Headers: GetConsumer200ResponseHeaders{
		ETag: entityTag(consumer.Version), CacheControl: noStore,
	}}, nil
}

func (o operations) ChangeConsumer(ctx context.Context, request ChangeConsumerRequestObject) (ChangeConsumerResponseObject, error) {
	base, err := accessRequest(ctx)
	if err != nil {
		return nil, err
	}
	version, err := versionIn(request.Params.IfMatch)
	if err != nil {
		return nil, err
	}
	consumer, err := o.developerAccess.ChangeConsumer(ctx, access.ChangeConsumer{
		Request: base, ConsumerID: request.ConsumerID, Version: version, Details: detailsOf(*request.Body),
	})
	if err != nil {
		return nil, err
	}
	return ChangeConsumer200JSONResponse{Body: consumerDTO(consumer), Headers: ChangeConsumer200ResponseHeaders{
		ETag: entityTag(consumer.Version), CacheControl: noStore,
	}}, nil
}

func (o operations) ListConsumers(ctx context.Context, request ListConsumersRequestObject) (ListConsumersResponseObject, error) {
	base, err := accessRequest(ctx)
	if err != nil {
		return nil, err
	}
	page, err := accessPaging(listOfConsumers, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	found, err := o.developerAccess.ListConsumers(ctx, access.ListConsumers{
		Request: base, Paging: page, ProductID: valueOf(request.Params.ProductID),
	})
	if err != nil {
		return nil, err
	}
	items := make([]Consumer, 0, len(found.Items))
	for _, consumer := range found.Items {
		items = append(items, consumerDTO(consumer))
	}
	return ListConsumers200JSONResponse{
		Body:    ConsumerList{Items: items, NextPageToken: accessToken(listOfConsumers, found.Next)},
		Headers: ListConsumers200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func grantLocation(g access.GrantView) string {
	return "/v1/products/" + g.ProductID + "/assets/" + g.AssetID + "/access-grants/" + g.ID
}

func (o operations) RequestAccess(ctx context.Context, request RequestAccessRequestObject) (RequestAccessResponseObject, error) {
	base, err := accessAssetRequest(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	grant, err := o.developerAccess.RequestAccess(ctx, access.RequestAccess{
		AssetRequest: base, ConsumerID: request.Body.ConsumerID,
		Environment: accessdomain.Environment(request.Body.Environment), Purpose: request.Body.Purpose,
		Existing: request.Body.Existing != nil && *request.Body.Existing, Note: valueOf(request.Body.Note),
	})
	if err != nil {
		return nil, err
	}
	return RequestAccess201JSONResponse{Body: grantDTO(grant), Headers: RequestAccess201ResponseHeaders{
		Location: grantLocation(grant), ETag: entityTag(grant.Version), CacheControl: noStore,
	}}, nil
}

func (o operations) GetAccessGrant(ctx context.Context, request GetAccessGrantRequestObject) (GetAccessGrantResponseObject, error) {
	base, err := accessAssetRequest(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	grant, err := o.developerAccess.GetGrant(ctx, access.GetGrant{AssetRequest: base, GrantID: request.GrantID})
	if err != nil {
		return nil, err
	}
	return GetAccessGrant200JSONResponse{Body: grantDTO(grant), Headers: GetAccessGrant200ResponseHeaders{
		ETag: entityTag(grant.Version), CacheControl: noStore,
	}}, nil
}

func (o operations) ChangeAccessGrant(ctx context.Context, request ChangeAccessGrantRequestObject) (ChangeAccessGrantResponseObject, error) {
	base, err := accessAssetRequest(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	version, err := versionIn(request.Params.IfMatch)
	if err != nil {
		return nil, err
	}
	grant, err := o.developerAccess.ChangeGrant(ctx, access.ChangeGrant{
		GetGrant: access.GetGrant{AssetRequest: base, GrantID: request.GrantID}, Version: version,
		Action: accessdomain.GrantAction(request.Body.Action), Note: valueOf(request.Body.Note),
	})
	if err != nil {
		return nil, err
	}
	return ChangeAccessGrant200JSONResponse{Body: grantDTO(grant), Headers: ChangeAccessGrant200ResponseHeaders{
		ETag: entityTag(grant.Version), CacheControl: noStore,
	}}, nil
}

func (o operations) ListAccessGrants(ctx context.Context, request ListAccessGrantsRequestObject) (ListAccessGrantsResponseObject, error) {
	base, err := accessAssetRequest(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	page, err := accessPaging(listOfAssetGrants, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	found, err := o.developerAccess.ListAssetGrants(ctx, access.ListAssetGrants{
		AssetRequest: base, Paging: page, Status: accessdomain.GrantStatus(valueOf(request.Params.Status)),
	})
	if err != nil {
		return nil, err
	}
	return ListAccessGrants200JSONResponse{
		Body: AssetAccessGrantList{
			Items: grantsDTO(found.Items), MayDecide: found.MayDecide, MayRequest: found.MayRequest,
			NextPageToken: accessToken(listOfAssetGrants, found.Next),
		},
		Headers: ListAccessGrants200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) ListCallerAccessGrants(ctx context.Context, request ListCallerAccessGrantsRequestObject) (ListCallerAccessGrantsResponseObject, error) {
	base, err := accessRequest(ctx)
	if err != nil {
		return nil, err
	}
	page, err := accessPaging(listOfMyGrants, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	found, err := o.developerAccess.ListMyGrants(ctx, access.ListMyGrants{
		Request: base, Paging: page, Status: accessdomain.GrantStatus(valueOf(request.Params.Status)),
	})
	if err != nil {
		return nil, err
	}
	return ListCallerAccessGrants200JSONResponse{
		Body:    AccessGrantList{Items: grantsDTO(found.Items), NextPageToken: accessToken(listOfMyGrants, found.Next)},
		Headers: ListCallerAccessGrants200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) ListAccessRequests(ctx context.Context, request ListAccessRequestsRequestObject) (ListAccessRequestsResponseObject, error) {
	base, err := accessRequest(ctx)
	if err != nil {
		return nil, err
	}
	page, err := accessPaging(listOfRequests, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	found, err := o.developerAccess.ListRequests(ctx, access.ListRequests{Request: base, Paging: page, ProductID: request.ProductID})
	if err != nil {
		return nil, err
	}
	return ListAccessRequests200JSONResponse{
		Body: AccessRequestList{
			Items: grantsDTO(found.Items), Total: found.Total, MayDecide: found.MayDecide,
			NextPageToken: accessToken(listOfRequests, found.Next),
		},
		Headers: ListAccessRequests200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) PublishAnnouncement(ctx context.Context, request PublishAnnouncementRequestObject) (PublishAnnouncementResponseObject, error) {
	base, err := accessAssetRequest(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	published, err := o.developerAccess.Announce(ctx, access.PublishAnnouncement{
		AssetRequest: base, Key: request.Params.IdempotencyKey, Kind: accessdomain.AnnouncementKind(request.Body.Kind),
		Title: request.Body.Title, Body: request.Body.Body, EffectiveOn: valueOf(request.Body.EffectiveOn),
	})
	if err != nil {
		return nil, err
	}
	return PublishAnnouncement201JSONResponse{
		Body: announcementDTO(published.Announcement, published.Current, published.Awaiting),
		Headers: PublishAnnouncement201ResponseHeaders{
			Location:     "/v1/products/" + published.ProductID + "/assets/" + published.AssetID + "/announcements/" + published.ID,
			CacheControl: noStore,
		},
	}, nil
}

func (o operations) ListAnnouncements(ctx context.Context, request ListAnnouncementsRequestObject) (ListAnnouncementsResponseObject, error) {
	base, err := accessAssetRequest(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	page, err := accessPaging(listOfAnnouncements, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	found, err := o.developerAccess.ListAnnouncements(ctx, access.ListAnnouncements{
		AssetRequest: base, Paging: page, Current: request.Params.Current != nil && bool(*request.Params.Current),
	})
	if err != nil {
		return nil, err
	}
	items := make([]Announcement, 0, len(found.Items))
	for _, a := range found.Items {
		items = append(items, announcementDTO(a.Announcement, a.Current, a.Awaiting))
	}
	return ListAnnouncements200JSONResponse{
		Body: AnnouncementList{
			Items: items, MayPublish: found.MayPublish, NextPageToken: accessToken(listOfAnnouncements, found.Next),
		},
		Headers: ListAnnouncements200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func ofAnnouncement(ctx context.Context, product, asset, announcement string) (access.OfAnnouncement, error) {
	base, err := accessAssetRequest(ctx, product, asset)
	return access.OfAnnouncement{AssetRequest: base, AnnouncementID: announcement}, err
}

func (o operations) WithdrawAnnouncement(ctx context.Context, request WithdrawAnnouncementRequestObject) (WithdrawAnnouncementResponseObject, error) {
	of, err := ofAnnouncement(ctx, request.ProductID, request.APIAssetID, request.AnnouncementID)
	if err != nil {
		return nil, err
	}
	withdrawn, err := o.developerAccess.WithdrawAnnouncement(ctx, access.WithdrawAnnouncement{OfAnnouncement: of, Reason: request.Body.Reason})
	if err != nil {
		return nil, err
	}
	return WithdrawAnnouncement200JSONResponse{
		Body:    announcementDTO(withdrawn.Announcement, withdrawn.Current, withdrawn.Awaiting),
		Headers: WithdrawAnnouncement200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) AcknowledgeAnnouncement(ctx context.Context, request AcknowledgeAnnouncementRequestObject) (AcknowledgeAnnouncementResponseObject, error) {
	of, err := ofAnnouncement(ctx, request.ProductID, request.APIAssetID, request.AnnouncementID)
	if err != nil {
		return nil, err
	}
	ack, err := o.developerAccess.Acknowledge(ctx, access.Acknowledge{OfAnnouncement: of, ConsumerID: request.Body.ConsumerID})
	if err != nil {
		return nil, err
	}
	return AcknowledgeAnnouncement200JSONResponse{
		Body: Acknowledgement{
			AnnouncementID: ack.AnnouncementID, ConsumerID: ack.ConsumerID,
			AcknowledgedAt: ack.At, AcknowledgedBy: principalDTO(ack.By),
		},
		Headers: AcknowledgeAnnouncement200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) ListAnnouncementRecipients(ctx context.Context, request ListAnnouncementRecipientsRequestObject) (ListAnnouncementRecipientsResponseObject, error) {
	of, err := ofAnnouncement(ctx, request.ProductID, request.APIAssetID, request.AnnouncementID)
	if err != nil {
		return nil, err
	}
	page, err := accessPaging(listOfRecipients, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	found, err := o.developerAccess.ListRecipients(ctx, access.ListRecipients{OfAnnouncement: of, Paging: page})
	if err != nil {
		return nil, err
	}
	items := make([]AnnouncementRecipient, 0, len(found.Items))
	for _, r := range found.Items {
		item := AnnouncementRecipient{Consumer: consumerSummary(r.Consumer), Environments: make([]AccessEnvironment, 0, len(r.Environments))}
		for _, environment := range r.Environments {
			item.Environments = append(item.Environments, AccessEnvironment(environment))
		}
		if r.Acknowledged != nil {
			item.AcknowledgedAt, item.AcknowledgedBy = &r.Acknowledged.At, optionalPrincipal(r.Acknowledged.By)
		}
		items = append(items, item)
	}
	return ListAnnouncementRecipients200JSONResponse{
		Body: AnnouncementRecipientList{
			Items: items, Total: found.Total, Acknowledged: found.Acknowledged,
			NextPageToken: accessToken(listOfRecipients, found.Next),
		},
		Headers: ListAnnouncementRecipients200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func (o operations) ListUnreadAnnouncements(ctx context.Context, request ListUnreadAnnouncementsRequestObject) (ListUnreadAnnouncementsResponseObject, error) {
	base, err := accessRequest(ctx)
	if err != nil {
		return nil, err
	}
	page, err := accessPaging(listOfUnread, request.Params.PageSize, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	found, err := o.developerAccess.ListUnread(ctx, access.ListUnread{Request: base, Paging: page})
	if err != nil {
		return nil, err
	}
	items := make([]UnreadAnnouncement, 0, len(found.Items))
	for _, u := range found.Items {
		items = append(items, UnreadAnnouncement{
			Announcement: announcementDTO(u.Announcement, u.Current, u.Consumers),
			AssetName:    u.AssetName, ProductName: u.ProductName,
		})
	}
	return ListUnreadAnnouncements200JSONResponse{
		Body:    UnreadAnnouncementList{Items: items, Total: found.Total, NextPageToken: accessToken(listOfUnread, found.Next)},
		Headers: ListUnreadAnnouncements200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func changelogDTO(entry access.ChangelogEntry) ChangelogEntry {
	publications := make([]ChangelogPublication, 0, len(entry.Publications))
	for _, p := range entry.Publications {
		publications = append(publications, ChangelogPublication{
			PublicationTargetID: p.TargetID, PortalKey: p.PortalKey, Audience: p.Audience,
			Environment: AccessEnvironment(p.Environment), Action: ChangelogPublicationAction(p.Action),
			Reason: p.Reason, At: p.At, Current: p.Current,
		})
	}
	changes := entry.Changes
	items := make([]ChangelogChange, 0, len(changes.Items))
	for _, change := range changes.Items {
		items = append(items, ChangelogChange{
			Category: ChangelogChangeCategory(change.Category), Classification: ChangelogChangeClassification(change.Classification),
			Code: change.Code, Pointer: optionalString(change.Pointer), Path: optionalString(change.Path),
			Method: optionalString(change.Method), Channel: optionalString(change.Channel), Operation: optionalString(change.Operation),
		})
	}
	return ChangelogEntry{
		ReleaseID: entry.ReleaseID, Version: entry.Version, Blocked: entry.Blocked, FirstPublishedAt: entry.FirstPublishedAt,
		Publications: publications,
		Changes: ChangelogComparison{
			Status: ChangelogComparisonStatus(changes.Status), ComparedReleaseID: optionalString(changes.WithReleaseID),
			ComparedVersion: optionalString(changes.WithVersion), Breaking: changes.Breaking, Added: changes.Added,
			Other: changes.Other, Truncated: changes.Truncated, Items: items,
		},
	}
}

func (o operations) ListAssetChangelog(ctx context.Context, request ListAssetChangelogRequestObject) (ListAssetChangelogResponseObject, error) {
	base, err := accessAssetRequest(ctx, request.ProductID, request.APIAssetID)
	if err != nil {
		return nil, err
	}
	var size *PageSize
	if request.Params.PageSize != nil {
		asked := PageSize(*request.Params.PageSize)
		size = &asked
	}
	page, err := accessPaging(listOfChangelog, size, request.Params.PageToken)
	if err != nil {
		return nil, err
	}
	found, err := o.developerAccess.ListChangelog(ctx, access.ListChangelog{AssetRequest: base, Paging: page})
	if errors.Is(err, accessdomain.ErrInvalid) && request.Params.PageToken != nil {
		// The release the token names is not in the changelog the caller reads.
		return nil, errPageTokenInvalid
	}
	if err != nil {
		return nil, err
	}
	items := make([]ChangelogEntry, 0, len(found.Items))
	for _, entry := range found.Items {
		items = append(items, changelogDTO(entry))
	}
	return ListAssetChangelog200JSONResponse{
		Body:    Changelog{Items: items, NextPageToken: accessToken(listOfChangelog, found.Next)},
		Headers: ListAssetChangelog200ResponseHeaders{CacheControl: noStore},
	}, nil
}

func accessProblem(err error) (Problem, bool) {
	switch {
	case errors.Is(err, access.ErrForbidden):
		return problem(http.StatusForbidden, CodeForbidden, "The caller may not perform this action."), true
	case errors.Is(err, access.ErrProductNotFound):
		return problem(http.StatusNotFound, CodeProductNotFound, ""), true
	case errors.Is(err, access.ErrAssetNotFound):
		return problem(http.StatusNotFound, "API_ASSET_NOT_FOUND", ""), true
	case errors.Is(err, access.ErrConsumerNotFound):
		return problem(http.StatusNotFound, CodeConsumerNotFound, ""), true
	case errors.Is(err, access.ErrGrantNotFound):
		return problem(http.StatusNotFound, CodeAccessGrantNotFound, ""), true
	case errors.Is(err, access.ErrAnnouncementNotFound):
		return problem(http.StatusNotFound, CodeAnnouncementNotFound, ""), true
	case errors.Is(err, access.ErrGrantExists):
		return problem(http.StatusConflict, CodeAccessGrantExists,
			"This application has a request or an approved access for the API in this environment already."), true
	case errors.Is(err, accessdomain.ErrGrantState):
		return problem(http.StatusConflict, CodeAccessGrantState, "The grant is not in a state for this action. Read it again."), true
	case errors.Is(err, access.ErrAssetRetired):
		return problem(http.StatusConflict, CodeAssetRetired, "The API is retired and takes no new access."), true
	case errors.Is(err, access.ErrProductSuspended):
		return problem(http.StatusConflict, CodeProductNotActive, "The product is suspended and takes no new work."), true
	case errors.Is(err, accessdomain.ErrAnnouncementWithdrawn):
		return problem(http.StatusConflict, CodeAnnouncementWithdrawn, "The announcement was withdrawn."), true
	case errors.Is(err, access.ErrNotExpected):
		return problem(http.StatusConflict, CodeAcknowledgementNotExpected,
			"The application has no approved access to the API."), true
	case errors.Is(err, access.ErrIdempotency):
		return problem(http.StatusConflict, "IDEMPOTENCY_CONFLICT", "The idempotency key was used for a different request."), true
	case errors.Is(err, access.ErrVersionMismatch):
		return problem(http.StatusPreconditionFailed, CodePreconditionFailed,
			"It changed since it was read. Read it again before deciding anew."), true
	case errors.Is(err, accessdomain.ErrSecret):
		return problem(http.StatusUnprocessableEntity, CodeConsumerSecretRejected,
			"A value looks like a secret. Fabric keeps none: leave it out."), true
	case errors.Is(err, accessdomain.ErrReasonRequired):
		return problem(http.StatusUnprocessableEntity, CodeAccessReasonRequired, "This action needs a reason."), true
	case errors.Is(err, access.ErrIssuerNotTrusted):
		return problem(http.StatusUnprocessableEntity, CodeOwnerIssuerNotTrusted,
			"An owner is named under an issuer this deployment does not trust."), true
	case errors.Is(err, accessdomain.ErrInvalid):
		return problem(http.StatusUnprocessableEntity, CodeRequestUnprocessable, ""), true
	default:
		return Problem{}, false
	}
}

package http

import (
	"context"
	"time"

	openapi_types "github.com/oapi-codegen/runtime/types"

	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	"go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
)

func (o operations) UpdateAsset(ctx context.Context, request UpdateAssetRequestObject) (UpdateAssetResponseObject, error) {
	base, err := catalogRequest(ctx, request.ProductID)
	if err != nil {
		return nil, err
	}
	version, err := versionIn(request.Params.IfMatch)
	if err != nil {
		return nil, err
	}
	asset, err := o.catalog.UpdateAsset(ctx, catalog.UpdateAsset{
		Request: base, AssetID: domain.AssetID(request.APIAssetID), Version: version,
		Description: domain.Description{
			DisplayName: request.Body.DisplayName, DomainKey: request.Body.DomainKey,
			Responsible: principalIn(request.Body.Responsible), Contact: valueOf(request.Body.Contact),
		},
	})
	if err != nil {
		return nil, err
	}
	body, err := assetOf(asset)
	if err != nil {
		return nil, err
	}
	return UpdateAsset200JSONResponse{Body: body, Headers: UpdateAsset200ResponseHeaders{
		CacheControl: noStore, ETag: entityTag(asset.Version),
	}}, nil
}

func (o operations) ChangeAssetLifecycle(ctx context.Context, request ChangeAssetLifecycleRequestObject) (ChangeAssetLifecycleResponseObject, error) {
	base, err := catalogRequest(ctx, request.ProductID)
	if err != nil {
		return nil, err
	}
	version, err := versionIn(request.Params.IfMatch)
	if err != nil {
		return nil, err
	}
	change := domain.LifecycleChange{
		To: domain.Lifecycle(request.Body.Lifecycle), Reason: valueOf(request.Body.Reason),
		Replacement: domain.AssetID(valueOf(request.Body.ReplacementAPIAssetID)),
	}
	change.GatewayRoutesRemoved = request.Body.GatewayRoutesRemoved != nil && *request.Body.GatewayRoutesRemoved
	if request.Body.SunsetDate != nil {
		change.SunsetDate = request.Body.SunsetDate.Format(time.DateOnly)
	}
	asset, err := o.catalog.ChangeAssetLifecycle(ctx, catalog.ChangeLifecycle{
		Request: base, AssetID: domain.AssetID(request.APIAssetID), Version: version, Change: change,
	})
	if err != nil {
		return nil, err
	}
	body, err := assetOf(asset)
	if err != nil {
		return nil, err
	}
	return ChangeAssetLifecycle200JSONResponse{Body: body, Headers: ChangeAssetLifecycle200ResponseHeaders{
		CacheControl: noStore, ETag: entityTag(asset.Version),
	}}, nil
}

func (o operations) RemoveAsset(ctx context.Context, request RemoveAssetRequestObject) (RemoveAssetResponseObject, error) {
	base, err := catalogRequest(ctx, request.ProductID)
	if err != nil {
		return nil, err
	}
	version, err := versionIn(request.Params.IfMatch)
	if err != nil {
		return nil, err
	}
	if err := o.catalog.RemoveAsset(ctx, catalog.RemoveAsset{
		Request: base, AssetID: domain.AssetID(request.APIAssetID), Version: version,
	}); err != nil {
		return nil, err
	}
	return RemoveAsset204Response{Headers: RemoveAsset204ResponseHeaders{CacheControl: noStore}}, nil
}

func principalIn(principal *Principal) domain.Principal {
	if principal == nil {
		return domain.Principal{}
	}
	return domain.Principal{Issuer: principal.Issuer, Subject: principal.Subject}
}

// lifecycleDetailOf is nil until the lifecycle of the asset has changed.
func lifecycleDetailOf(note domain.LifecycleNote) (*AssetLifecycleDetail, error) {
	if note.ChangedAt.IsZero() {
		return nil, nil
	}
	detail := &AssetLifecycleDetail{
		ChangedAt: note.ChangedAt, ChangedBy: Principal{Issuer: note.ChangedBy.Issuer, Subject: note.ChangedBy.Subject},
		Reason: optionalString(note.Reason), ReplacementAPIAssetID: optionalString(string(note.Replacement)),
	}
	if note.GatewayRoutesRemoved {
		detail.GatewayRoutesRemoved = &note.GatewayRoutesRemoved
	}
	if note.SunsetDate != "" {
		day, err := time.Parse(time.DateOnly, note.SunsetDate)
		if err != nil {
			return nil, err
		}
		detail.SunsetDate = &openapi_types.Date{Time: day}
	}
	return detail, nil
}

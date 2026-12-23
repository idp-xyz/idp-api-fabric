package http

import (
	"context"

	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	"go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
)

type SearchQuery struct {
	catalog.Request
	Text  string
	Limit int
}

type SearchPage struct {
	Items    []SearchHit
	Indexing bool
}

// SearchHit is an operation that matched, of an asset, with the release or
// else the revision it was found in.
type SearchHit struct {
	Asset    domain.Asset
	Result   registry.SearchResult
	Release  *SearchRelease
	Sequence int64 // of the revision, where there is no release
}

type SearchRelease struct {
	ID           string
	Version      string
	Destinations []SearchDestination
}

type SearchDestination struct {
	TargetID    string
	Environment string
}

func (o operations) SearchContracts(ctx context.Context, request SearchContractsRequestObject) (SearchContractsResponseObject, error) {
	base, err := catalogRequest(ctx, request.ProductID)
	if err != nil {
		return nil, err
	}
	query := SearchQuery{Request: base, Text: request.Params.Q}
	if request.Params.Limit != nil {
		query.Limit = *request.Params.Limit
	}
	page, err := o.workbench.Search(ctx, query)
	if err != nil {
		return nil, err
	}
	body := ContractSearchResult{Items: make([]ContractSearchHit, 0, len(page.Items)), Indexing: page.Indexing}
	for _, hit := range page.Items {
		body.Items = append(body.Items, showSearchHit(hit))
	}
	return SearchContracts200JSONResponse{Body: body, Headers: SearchContracts200ResponseHeaders{CacheControl: noStore}}, nil
}

func showSearchHit(hit SearchHit) ContractSearchHit {
	operation, revision := hit.Result.Operation, hit.Result.Source.RevisionID
	shown := ContractSearchHit{
		Method: operation.Method, Path: operation.Path, OperationID: optionalString(operation.OperationID),
		Summary: optionalString(operation.Summary), Matched: make([]ContractSearchMatch, 0, len(hit.Result.Matched)),
	}
	shown.Asset.APIAssetID, shown.Asset.AssetKey = string(hit.Asset.ID), hit.Asset.Key
	shown.Asset.DisplayName, shown.Asset.APIKind = hit.Asset.DisplayName, ContractSearchHitAssetAPIKind(hit.Asset.Kind)
	if release := hit.Release; release != nil {
		shown.Release = &struct {
			Destinations []struct {
				Environment         string     `json:"environment"`
				PublicationTargetID Identifier `json:"publication_target_id"`
			} `json:"destinations"`
			ReleaseID  Identifier `json:"release_id"`
			RevisionID Identifier `json:"revision_id"`
			Version    string     `json:"version"`
		}{ReleaseID: release.ID, RevisionID: revision, Version: release.Version}
		for _, destination := range release.Destinations {
			shown.Release.Destinations = append(shown.Release.Destinations, struct {
				Environment         string     `json:"environment"`
				PublicationTargetID Identifier `json:"publication_target_id"`
			}{destination.Environment, destination.TargetID})
		}
	} else {
		shown.Revision = &struct {
			RevisionID       Identifier `json:"revision_id"`
			RevisionSequence int64      `json:"revision_sequence"`
		}{revision, hit.Sequence}
	}
	for _, match := range hit.Result.Matched {
		why := ContractSearchMatch{
			In: ContractSearchMatchIn(match.In), Status: optionalString(match.Status), Text: optionalString(match.Text),
			Field: optionalString(match.Field), Description: optionalString(match.Description),
		}
		if match.Part != "" {
			part := ContractSearchMatchPart(match.Part)
			why.Part = &part
		}
		// The schema of a body that is itself the match has no name.
		if match.Field == "" && match.Part == "" {
			why.Field = new(string)
		}
		shown.Matched = append(shown.Matched, why)
	}
	return shown
}

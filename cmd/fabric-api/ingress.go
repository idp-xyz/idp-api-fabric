package main

import (
	"context"
	"errors"

	catalog "go.idp.xyz/idp-api-fabric/internal/apicatalog/application"
	catalogdomain "go.idp.xyz/idp-api-fabric/internal/apicatalog/domain"
	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	registryports "go.idp.xyz/idp-api-fabric/internal/contractregistry/ports"
	checkopenapi "go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi"
	checkdomain "go.idp.xyz/idp-api-fabric/internal/policyreview/domain"
	publicationdomain "go.idp.xyz/idp-api-fabric/internal/publication/domain"
	publicationports "go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// What an ingress target asks of the rest of Fabric (ADR-0010).

// OwnAPI reads an asset for a binding, holding it against its retirement and
// removal until the binding is written.
func (s publicationAuthority) OwnAPI(ctx context.Context, productID, assetID string) (string, bool, bool, error) {
	asset, err := s.catalog.AdmitWork(ctx, catalogdomain.ProductID(productID), catalogdomain.AssetID(assetID))
	if errors.Is(err, catalog.ErrAssetNotFound) {
		return "", false, false, nil
	}
	return string(asset.ProviderID), asset.Kind == catalogdomain.KindHTTP, err == nil, err
}

// IngressAdmission verifies a release as Admission does and reads what the
// ingress takes of its contract, from the artifact verified against its
// digest.
func (s publicationAuthority) IngressAdmission(ctx context.Context, request publicationdomain.Request, workspaceID, releaseID, previousID string, compare bool) (publicationports.IngressRelease, error) {
	if err := s.admitWork(ctx, request.ProductID, request.AssetID); err != nil {
		return publicationports.IngressRelease{}, err
	}
	release, artifact, classification, err := s.verify(ctx, assetOf(request, workspaceID), releaseID, previousID, compare)
	if err != nil {
		return publicationports.IngressRelease{}, err
	}
	contract, err := ingressContract(artifact.Payload)
	contract.Version = release.Version
	return publicationports.IngressRelease{
		CheckRunID: release.Evidence.CheckRunID, Contract: contract, Compatibility: string(classification),
	}, err
}

// Contract reads a release or a revision of the asset as its reader does.
func (s publicationAuthority) Contract(ctx context.Context, request publicationdomain.Request, workspaceID, releaseID, revisionID string) (publicationdomain.Contract, error) {
	query := registryports.ScopeQuery{
		Caller: registrydomain.Principal(request.Caller), ProductID: request.ProductID, AssetID: request.AssetID,
		CorrelationID: request.CorrelationID,
	}
	if revisionID != "" {
		recorded, err := s.contracts.GetRevisionSource(ctx, query, revisionID)
		if err != nil {
			return publicationdomain.Contract{}, err
		}
		return contractOf(sourceOfRevision(recorded.Revision, recorded.Files)), nil
	}
	release, err := s.releases.GetRelease(ctx, query, releaseID)
	if err != nil {
		return publicationdomain.Contract{}, err
	}
	_, payload, err := s.releases.ReleaseMaterial(ctx, release)
	if err != nil {
		return publicationdomain.Contract{}, err
	}
	contract, err := ingressContract(payload)
	contract.Version = release.Version
	return contract, err
}

// ingressContract is what the ingress takes of an artifact. One that is no
// OpenAPI source has nothing it takes.
func ingressContract(payload []byte) (publicationdomain.Contract, error) {
	source, err := registrydomain.ReadArtifact(payload)
	if err != nil {
		return publicationdomain.Contract{}, err
	}
	if source.Format != registrydomain.ArtifactFormat {
		return publicationdomain.Contract{Problems: []publicationdomain.RouteProblem{{Reason: checkopenapi.ReasonNoRoutes}}}, nil
	}
	files := make([]checkdomain.SourceFile, 0, len(source.Files))
	for _, file := range source.Files {
		files = append(files, checkdomain.SourceFile(file))
	}
	return contractOf(checkdomain.Source{
		Specification: checkdomain.OpenAPI, Entrypoint: source.Entrypoint, Files: files,
	}), nil
}

func contractOf(source checkdomain.Source) publicationdomain.Contract {
	if source.Specification != checkdomain.OpenAPI {
		return publicationdomain.Contract{Problems: []publicationdomain.RouteProblem{{Reason: checkopenapi.ReasonNoRoutes}}}
	}
	read := checkopenapi.Ingress(source)
	var contract publicationdomain.Contract
	for _, operation := range read.Operations {
		contract.Operations = append(contract.Operations, publicationdomain.PreviewRoute(operation))
	}
	for _, problem := range read.Problems {
		contract.Problems = append(contract.Problems, publicationdomain.RouteProblem{
			Reason: problem.Reason, Path: problem.Path, Method: problem.Method,
		})
	}
	return contract
}

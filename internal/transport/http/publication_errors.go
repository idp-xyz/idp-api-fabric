package http

import (
	"errors"
	"net/http"

	registry "go.idp.xyz/idp-api-fabric/internal/contractregistry/application"
	registrydomain "go.idp.xyz/idp-api-fabric/internal/contractregistry/domain"
	publication "go.idp.xyz/idp-api-fabric/internal/publication/application"
	"go.idp.xyz/idp-api-fabric/internal/publication/domain"
	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// publishReasonRequired is the code of every refusal that a reason lifts.
const publishReasonRequired = "PUBLISH_REASON_REQUIRED"

func publicationProblem(err error) (Problem, bool) {
	var unexplained *domain.ReasonRequired
	var routes *publication.RoutesRefused
	switch {
	case errors.As(err, &routes):
		return routesProblem(routes), true
	case errors.Is(err, publication.ErrAssetNotBound):
		return problem(http.StatusNotFound, "INGRESS_ASSET_NOT_BOUND", "No backend of the target is bound to the asset."), true
	case errors.Is(err, domain.ErrBackendNotFound):
		return problem(http.StatusNotFound, "INGRESS_BACKEND_NOT_FOUND", ""), true
	case errors.Is(err, domain.ErrBackendBound):
		return problem(http.StatusConflict, "INGRESS_BACKEND_BOUND", "A backend that is bound to an asset cannot leave the excerpt."), true
	case errors.Is(err, publication.ErrBindingInUse):
		return problem(http.StatusConflict, "INGRESS_BINDING_IN_USE", "Withdraw the routes of the bound asset and wait for the gateway to revoke them first."), true
	case errors.Is(err, ports.ErrAssetBound):
		return problem(http.StatusConflict, "INGRESS_ASSET_BOUND", "The asset is bound to an ingress backend of the environment already."), true
	case errors.Is(err, ErrRollbackReason):
		return problem(http.StatusConflict, publishReasonRequired,
			"A reason is required: a destination served this release before and is being returned to it."), true
	case errors.As(err, &unexplained):
		return problem(http.StatusConflict, publishReasonRequired,
			"A reason is required: the change from the release a destination served last is classified "+unexplained.Classification+"."), true
	case errors.Is(err, registry.ErrReleaseNotFound):
		return problem(http.StatusNotFound, "RELEASE_NOT_FOUND", ""), true
	case errors.Is(err, registry.ErrReleaseConflict):
		return problem(http.StatusConflict, "RELEASE_VERSION_CONFLICT", "That version already names another release."), true
	case errors.Is(err, registry.ErrReleaseBlocked):
		return problem(http.StatusConflict, "RELEASE_ACCESS_BLOCKED", "An access block of this release stands on a publication target of the product."), true
	case errors.Is(err, publication.ErrTargetNotFound):
		return problem(http.StatusNotFound, "PUBLICATION_TARGET_NOT_FOUND", ""), true
	case errors.Is(err, publication.ErrNoVisibleArtifact):
		return problem(http.StatusNotFound, "PUBLISHED_ARTIFACT_NOT_FOUND", ""), true
	case errors.Is(err, publication.ErrUnavailableTarget):
		return problem(http.StatusConflict, "PUBLICATION_TARGET_UNAVAILABLE", "The target has no configured authorized origin."), true
	case errors.Is(err, ports.ErrGatewayKeyTaken):
		return problem(http.StatusConflict, "GATEWAY_KEY_TAKEN", "Another target of the gateway sends to this gateway endpoint."), true
	case errors.Is(err, publication.ErrTargetPaused):
		return problem(http.StatusConflict, "GATEWAY_TARGET_PAUSED", "The target sends nothing until the generation of its pool is settled."), true
	case errors.Is(err, publication.ErrAssetNotFound):
		return problem(http.StatusNotFound, "API_ASSET_NOT_FOUND", ""), true
	case errors.Is(err, domain.ErrWithdrawUnavailable):
		return problem(http.StatusConflict, "GATEWAY_WITHDRAW_UNAVAILABLE", "The gateway cannot withdraw a route; restore or resubmit instead."), true
	case errors.Is(err, domain.ErrRouteRemoval):
		return problem(http.StatusConflict, "GATEWAY_ROUTE_REMOVAL_UNAVAILABLE", "The gateway cannot withdraw a route, so no route leaves the table."), true
	case errors.Is(err, domain.ErrRouteNotInRelease):
		return problem(http.StatusConflict, "ROUTE_NOT_IN_RELEASE", "A route of the table is not an operation of the release."), true
	case errors.Is(err, domain.ErrConfiguration):
		return problem(http.StatusPreconditionFailed, CodePreconditionFailed, "Read the target's current configuration version before trying again."), true
	case errors.Is(err, publication.ErrOriginMismatch):
		return problem(http.StatusConflict, "ASSET_ORIGIN_MISMATCH", "The origin of the asset does not fit the target: an external provider API goes to internal portals and to the gateway route target registered for it."), true
	case errors.Is(err, publication.ErrProductSuspended):
		return problem(http.StatusConflict, CodeProductNotActive, "The product is suspended and takes no new work."), true
	case errors.Is(err, publication.ErrForbidden):
		return problem(http.StatusForbidden, CodeForbidden, "The caller may not perform this action."), true
	case errors.Is(err, publication.ErrBlocked):
		return problem(http.StatusConflict, "PUBLICATION_BLOCKED", "An access block covers this target, slot or release."), true
	case errors.Is(err, publication.ErrBlockExists):
		return problem(http.StatusConflict, "ACCESS_BLOCK_EXISTS", "An active block covers the same scope."), true
	case errors.Is(err, publication.ErrBlockNotFound):
		return problem(http.StatusNotFound, "ACCESS_BLOCK_NOT_FOUND", ""), true
	case errors.Is(err, publication.ErrBlockCleared):
		return problem(http.StatusConflict, "ACCESS_BLOCK_CLEARED", ""), true
	case errors.Is(err, publication.ErrWithdrawFirst):
		return problem(http.StatusConflict, "WITHDRAW_BEFORE_CLEARING", "Withdraw affected publications before clearing the block."), true
	case errors.Is(err, domain.ErrGeneration):
		return problem(http.StatusPreconditionFailed, CodePreconditionFailed, "Read the slot's current generation before trying again."), true
	case errors.Is(err, domain.ErrIdempotency):
		return problem(http.StatusConflict, "IDEMPOTENCY_CONFLICT", "The idempotency key was used for a different request on this slot."), true
	case errors.Is(err, domain.ErrAlreadyActive):
		return problem(http.StatusConflict, "RELEASE_ALREADY_ACTIVE", ""), true
	case errors.Is(err, domain.ErrNoActiveRelease):
		return problem(http.StatusConflict, "NO_ACTIVE_RELEASE", ""), true
	case errors.Is(err, domain.ErrNotInHistory):
		return problem(http.StatusConflict, "RELEASE_NOT_IN_SLOT_HISTORY", ""), true
	case errors.Is(err, domain.ErrInvalid), errors.Is(err, registrydomain.ErrReleaseVersion), errors.Is(err, registrydomain.ErrInvalidSearch):
		return problem(http.StatusUnprocessableEntity, CodeRequestUnprocessable, ""), true
	default:
		return Problem{}, false
	}
}

func routesProblem(refused *publication.RoutesRefused) Problem {
	code, detail := "INGRESS_ROUTES_REFUSED", "The routes of the release cannot be published to this backend."
	if refused.Closes {
		code, detail = "INGRESS_CLOSES_HANDWRITTEN_ROUTES", "The first publication closes routes written by hand; acknowledge each of them."
	}
	found := problem(http.StatusConflict, code, detail)
	problems := showProblems(refused.Problems)
	found.Problems, found.ProblemCount = &problems, &refused.ProblemCount
	return found
}

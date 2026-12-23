package application

import (
	"context"

	"go.idp.xyz/idp-api-fabric/internal/productgovernance/domain"
)

// ConsumerScope is what a principal holds in a product, as Developer Access
// asks: who reads an asset, who decides who uses it and who announces its
// changes (ADR-0014 §5). The lists are of workspaces.
type ConsumerScope struct {
	Found  bool
	Name   string
	Active bool
	Known  bool
	Owner  bool
	// Security is a security role of the product.
	Security    bool
	Members     []domain.WorkspaceID
	Maintainers []domain.WorkspaceID
	Publishers  []domain.WorkspaceID
	// Material are the workspaces where it reads the contract revisions, and
	// Readers where it is an internal reader of what is published.
	Material []domain.WorkspaceID
	Readers  []domain.WorkspaceID
}

func (scope *ConsumerScope) add(memberships []domain.Membership) {
	for _, membership := range memberships {
		id := membership.WorkspaceID
		scope.Members = append(scope.Members, id)
		switch membership.Role {
		case domain.RoleWorkspaceMaintainer:
			scope.Maintainers = append(scope.Maintainers, id)
		case domain.RoleInternalPublisher:
			scope.Publishers = append(scope.Publishers, id)
		case domain.RoleInternalReader:
			scope.Readers = append(scope.Readers, id)
		}
		for _, role := range revisionReaders {
			if membership.Role == role {
				scope.Material = append(scope.Material, id)
			}
		}
	}
}

// ReadConsumerScope reads what actor holds in the product, in every
// workspace.
func (s *ProductGovernance) ReadConsumerScope(ctx context.Context, actor domain.Principal, product domain.ProductID) (ConsumerScope, error) {
	if err := known(actor); err != nil {
		return ConsumerScope{}, err
	}
	if _, err := domain.ParseProductID(string(product)); err != nil {
		return ConsumerScope{}, ErrProductNotFound
	}
	seen, err := s.survey(ctx, actor, product, "", "")
	if err != nil || !seen.productFound {
		return ConsumerScope{}, err
	}
	scope := ConsumerScope{
		Found: true, Name: seen.product.DisplayName, Active: seen.product.Status == domain.ProductActive,
		Known: s.knows(seen.standing, actor), Owner: seen.standing.Owns(), Security: holdsSecurityRole(seen.standing.Roles),
	}
	scope.add(seen.standing.Memberships)
	return scope, nil
}

// HoldConsumerScope is ReadConsumerScope for one workspace, with the grants
// of actor there and in the product locked until the transaction of ctx ends:
// either a write commits before a revocation, or it is refused.
func (s *ProductGovernance) HoldConsumerScope(ctx context.Context, actor domain.Principal,
	product domain.ProductID, workspace domain.WorkspaceID) (ConsumerScope, error) {
	members, err := s.deps.Memberships.LockHeldInWorkspace(ctx, product, workspace, actor)
	if err != nil {
		return ConsumerScope{}, err
	}
	if _, err := s.deps.Roles.LockHeldRoles(ctx, product, actor); err != nil {
		return ConsumerScope{}, err
	}
	scope, err := s.ReadConsumerScope(ctx, actor, product)
	if err != nil {
		return ConsumerScope{}, err
	}
	// What counts in the workspace is what was locked.
	scope.Members, scope.Maintainers, scope.Publishers, scope.Material, scope.Readers = nil, nil, nil, nil, nil
	scope.add(members)
	return scope, nil
}

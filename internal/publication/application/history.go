package application

import (
	"context"
	"errors"

	"go.idp.xyz/idp-api-fabric/internal/publication/ports"
)

// Documents says what an asset published to its documentation targets. Like
// ReleaseBlocks it asks nothing of the caller and grants it nothing: who may
// read the history of the asset is decided before it is asked.
type Documents struct{ store ports.DocumentHistory }

func NewDocuments(store ports.DocumentHistory) (*Documents, error) {
	if store == nil {
		return nil, errors.New("reading what was published requires its storage")
	}
	return &Documents{store: store}, nil
}

// DocumentedRelease is a release that was active on a portal target.
type DocumentedRelease struct {
	ReleaseID    string
	Publications []ports.DocumentPublication
	// Blocked says an access block in force names the release, or covers it
	// on a target it was published to.
	Blocked bool
}

// History is read in the transaction of ctx, which it requires. An empty
// audience reads the portal targets of every one.
func (d *Documents) History(ctx context.Context, productID, assetID, audience string) ([]DocumentedRelease, error) {
	publications, err := d.store.DocumentPublications(ctx, productID, assetID, audience)
	if err != nil {
		return nil, err
	}
	var releases []DocumentedRelease
	index := map[string]int{}
	refs := make([]ports.SlotRef, 0, len(publications))
	for _, publication := range publications {
		at, seen := index[publication.ReleaseID]
		if !seen {
			at = len(releases)
			index[publication.ReleaseID] = at
			releases = append(releases, DocumentedRelease{ReleaseID: publication.ReleaseID})
		}
		releases[at].Publications = append(releases[at].Publications, publication)
		refs = append(refs, ports.SlotRef{TargetID: publication.Target.ID, AssetID: assetID, ReleaseID: publication.ReleaseID})
	}
	if len(refs) == 0 {
		return releases, nil
	}
	// The targets are held before the blocks are read, as for a download.
	for i := range releases {
		if releases[i].Blocked, err = d.store.ReleaseBlocked(ctx, productID, assetID, releases[i].ReleaseID); err != nil {
			return nil, err
		}
	}
	blocked, err := d.store.Blocked(ctx, productID, refs)
	if err != nil {
		return nil, err
	}
	for i, ref := range refs {
		if blocked[i] {
			releases[index[ref.ReleaseID]].Blocked = true
		}
	}
	return releases, nil
}

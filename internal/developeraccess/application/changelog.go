package application

import (
	"context"
	"slices"
	"strings"
	"time"

	"go.idp.xyz/idp-api-fabric/internal/developeraccess/domain"
	"go.idp.xyz/idp-api-fabric/internal/developeraccess/ports"
)

const (
	defaultChangelogPage = 20
	maxChangelogPage     = 50
	// maxChangeDetails bounds the changes of an entry that are listed.
	maxChangeDetails = 50
)

type ComparisonStatus string

const (
	Compared ComparisonStatus = "COMPARED"
	// First is the earliest version, which has nothing to compare with.
	First ComparisonStatus = "FIRST"
	// Withheld is for a release an access block covers, or one that follows
	// such a release: its content is not told to whoever reads only what is
	// published.
	Withheld ComparisonStatus = "WITHHELD"
)

type ChangeCategory string

const (
	Breaking ChangeCategory = "BREAKING"
	Added    ChangeCategory = "ADDED"
	Other    ChangeCategory = "OTHER"
)

// The codes of the comparison that add something and take nothing.
var additions = []string{"PATH_ADDED", "OPERATION_ADDED", "CHANNEL_ADDED", "OPTIONAL_PARAMETER", "OPTIONAL_REQUEST_BODY"}

func categoryOf(change ports.ContractChange) ChangeCategory {
	switch {
	case change.Classification == "BREAKING":
		return Breaking
	case slices.Contains(additions, change.Code):
		return Added
	}
	return Other
}

type ChangeDetail struct {
	Category ChangeCategory
	ports.ContractChange
	// Path and Method name the HTTP operation the change is in; Channel and
	// Operation the event one. Each is empty where the change names none.
	Path      string
	Method    string
	Channel   string
	Operation string
}

var unescape = strings.NewReplacer("~1", "/", "~0", "~")

func detailOf(change ports.ContractChange) ChangeDetail {
	detail := ChangeDetail{Category: categoryOf(change), ContractChange: change}
	parts := strings.Split(change.Pointer, "/")
	for i := range parts {
		parts[i] = unescape.Replace(parts[i])
	}
	if len(parts) < 3 {
		return detail
	}
	switch parts[1] {
	case "paths":
		detail.Path = parts[2]
		if len(parts) > 3 && slices.Contains([]string{"get", "put", "post", "delete", "options", "head", "patch", "trace", "query"}, parts[3]) {
			detail.Method = strings.ToUpper(parts[3])
		}
	case "channels":
		detail.Channel = parts[2]
	case "operations":
		detail.Operation = parts[2]
	}
	return detail
}

type Changes struct {
	Status ComparisonStatus
	// With is the release compared with: the one before in the order of the
	// versions.
	WithReleaseID string
	WithVersion   string
	Breaking      int
	Added         int
	Other         int
	// Items are at most fifty of the changes, breaking ones first.
	Items []ChangeDetail
	// Truncated says there are more changes than the counts and the items
	// tell of.
	Truncated bool
}

type ChangelogEntry struct {
	ports.PublishedRelease
	// FirstPublishedAt is when the release first reached a target the caller
	// is told of.
	FirstPublishedAt time.Time
	Changes          Changes
}

type ChangelogPage struct {
	Items []ChangelogEntry
	Next  *ports.Position
}

type ListChangelog struct {
	AssetRequest
	Paging
}

// ListChangelog lists the releases of an asset that were active on a
// documentation target, the highest version first, each with what changed
// since the version before. Whoever reads what the asset publishes may
// (AC-16). Only releases that were published to the caller are listed and
// compared: with no grant that reads the revisions, those of the internal
// audience.
func (s *DeveloperAccess) ListChangelog(ctx context.Context, query ListChangelog) (ChangelogPage, error) {
	const action = "changelog.read"
	size := query.Size
	if size == 0 {
		size = defaultChangelogPage
	}
	paging := Paging{Size: size, After: query.After}
	if _, err := paging.size(); err != nil || size > maxChangelogPage {
		return ChangelogPage{}, domain.ErrInvalid
	}
	var (
		releases  []ports.PublishedRelease
		workspace string
		material  bool
	)
	err := s.within(ctx, "read the changelog of an API", func(tx context.Context) error {
		standing, asset, err := s.visible(tx, query.AssetRequest, action, resourceRelease)
		if err != nil {
			return err
		}
		if !standing.ReadsPublished(asset.WorkspaceID) {
			return query.refuse(ErrForbidden, action, query.ProductID, resourceRelease, "")
		}
		workspace, material = asset.WorkspaceID, standing.ReadsRevisions(asset.WorkspaceID)
		releases, err = s.deps.Releases.Published(tx, query.ProductID, workspace, query.AssetID, !material)
		return err
	})
	if err != nil {
		return ChangelogPage{}, err
	}
	slices.SortFunc(releases, func(a, b ports.PublishedRelease) int { return domain.CompareVersions(b.Version, a.Version) })

	start := 0
	if query.After != nil {
		start = 1 + slices.IndexFunc(releases, func(r ports.PublishedRelease) bool { return r.ReleaseID == query.After.ID })
		if start == 0 {
			return ChangelogPage{}, domain.ErrInvalid
		}
	}
	end := min(start+size, len(releases))
	page := ChangelogPage{Items: make([]ChangelogEntry, 0, end-start)}
	for i := start; i < end; i++ {
		entry := ChangelogEntry{PublishedRelease: releases[i], FirstPublishedAt: releases[i].Publications[0].At}
		var previous *ports.PublishedRelease
		if i+1 < len(releases) {
			previous = &releases[i+1]
		}
		entry.Changes, err = s.changes(ctx, query, workspace, material, releases[i], previous)
		if err != nil {
			return ChangelogPage{}, s.finish(ctx, "compare two releases", err)
		}
		page.Items = append(page.Items, entry)
	}
	if end < len(releases) {
		last := releases[end-1]
		page.Next = &ports.Position{At: last.Publications[0].At, ID: last.ReleaseID}
	}
	return page, nil
}

func (s *DeveloperAccess) changes(ctx context.Context, query ListChangelog, workspace string, material bool,
	release ports.PublishedRelease, previous *ports.PublishedRelease) (Changes, error) {
	changes := Changes{Status: First, Items: []ChangeDetail{}}
	if previous == nil {
		return changes, nil
	}
	changes.Status, changes.WithReleaseID, changes.WithVersion = Compared, previous.ReleaseID, previous.Version
	if !material && (release.Blocked || previous.Blocked) {
		changes.Status = Withheld
		return changes, nil
	}
	if release.RevisionID == previous.RevisionID {
		return changes, nil
	}
	compared, err := s.deps.Releases.Compare(ctx, query.ProductID, workspace, query.AssetID, previous.RevisionID, release.RevisionID)
	if err != nil {
		return Changes{}, err
	}
	details := make([]ChangeDetail, 0, len(compared.Changes))
	for _, change := range compared.Changes {
		detail := detailOf(change)
		switch detail.Category {
		case Breaking:
			changes.Breaking++
		case Added:
			changes.Added++
		default:
			changes.Other++
		}
		details = append(details, detail)
	}
	order := map[ChangeCategory]int{Breaking: 0, Added: 1, Other: 2}
	slices.SortStableFunc(details, func(a, b ChangeDetail) int { return order[a.Category] - order[b.Category] })
	changes.Truncated = compared.Truncated || len(details) > maxChangeDetails
	changes.Items = details[:min(len(details), maxChangeDetails)]
	return changes, nil
}

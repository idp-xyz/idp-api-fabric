package application

import "go.idp.xyz/idp-api-fabric/internal/policyreview/domain"

// CompareSources is Classify with every change told: for the changelog of an
// asset, between the revisions of two of its releases. It records nothing and
// asks nothing of a caller, who is authorized before.
func (c *Checks) CompareSources(baseline, candidate domain.Source) (domain.Comparison, error) {
	_, comparator, err := c.toolsFor(candidate)
	if err != nil {
		return domain.Comparison{}, err
	}
	if baseline.Specification != candidate.Specification {
		return domain.Comparison{}, ErrBaselineMismatch
	}
	return comparator.Compare(baseline, candidate), nil
}

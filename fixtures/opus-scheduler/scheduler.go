// Package scheduler assigns queued work orders to available machine cells.
package scheduler

import (
	"errors"
	"time"
)

// Cell is a machining cell that can accept work.
type Cell struct {
	ID           string
	Capabilities []string
	BusyUntil    time.Time
}

// WorkOrder is a queued job awaiting a cell.
type WorkOrder struct {
	ID       string
	Requires []string
	DueBy    time.Time
}

var ErrNoEligibleCell = errors.New("no cell satisfies the work order's capabilities")

// Assign picks the cell that frees up soonest among those capable of the work.
// Earliest-available rather than round-robin: cells are not interchangeable
// here, so spreading load evenly across them is the wrong objective.
func Assign(order WorkOrder, cells []Cell, now time.Time) (Cell, error) {
	var best Cell
	found := false

	for _, cell := range cells {
		if !capable(cell, order.Requires) {
			continue
		}
		if !found || cell.BusyUntil.Before(best.BusyUntil) {
			best, found = cell, true
		}
	}

	if !found {
		return Cell{}, ErrNoEligibleCell
	}
	return best, nil
}

func capable(cell Cell, required []string) bool {
	have := make(map[string]struct{}, len(cell.Capabilities))
	for _, c := range cell.Capabilities {
		have[c] = struct{}{}
	}
	for _, r := range required {
		if _, ok := have[r]; !ok {
			return false
		}
	}
	return true
}

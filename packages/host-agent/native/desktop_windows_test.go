//go:build windows

package main

import "testing"

func TestStickyDesktopTrackerSwitchesOnlyOnDesktopChange(t *testing.T) {
	var (
		nextHandle     uintptr = 100
		inputName              = "Winlogon"
		threadDesktop  uintptr = 1
		desktopNames           = map[uintptr]string{1: "Default"}
		beforeCalls            = 0
		setCalls               = 0
		closedHandles          = []uintptr{}
		closedByHandle         = map[uintptr]bool{}
	)

	ops := desktopOps{
		enabled: func() bool { return true },
		openInputDesktop: func() uintptr {
			nextHandle++
			desktopNames[nextHandle] = inputName
			return nextHandle
		},
		getThreadDesktop: func() uintptr {
			return threadDesktop
		},
		desktopName: func(h uintptr) string {
			return desktopNames[h]
		},
		setThreadDesktop: func(h uintptr) bool {
			setCalls++
			threadDesktop = h
			return true
		},
		closeDesktop: func(h uintptr) {
			closedHandles = append(closedHandles, h)
			closedByHandle[h] = true
		},
	}

	var tracker stickyDesktopTracker

	// Frame 1: Default -> Winlogon should release DXGI once and stay attached.
	if switched := tracker.syncInputDesktopWithOps(ops, func() { beforeCalls++ }); !switched {
		t.Fatalf("expected initial transition to Winlogon")
	}
	if beforeCalls != 1 || setCalls != 1 {
		t.Fatalf("expected beforeCalls=1 setCalls=1, got before=%d set=%d", beforeCalls, setCalls)
	}
	firstAttached := tracker.attachedHandle
	if closedByHandle[firstAttached] {
		t.Fatalf("newly attached Winlogon handle %d must stay open while active", firstAttached)
	}

	// Frames 2 & 3 on Winlogon: must NOT call beforeSwitch or SetThreadDesktop again.
	for i := 0; i < 2; i++ {
		if switched := tracker.syncInputDesktopWithOps(ops, func() { beforeCalls++ }); switched {
			t.Fatalf("did not expect desktop switch on frame %d while already on Winlogon", i+2)
		}
	}
	if beforeCalls != 1 || setCalls != 1 {
		t.Fatalf("expected no extra DXGI releases on same desktop, got before=%d set=%d", beforeCalls, setCalls)
	}
	if len(closedHandles) != 2 {
		t.Fatalf("expected 2 probe handles closed immediately, got %v", closedHandles)
	}

	// Frame 4: Unlock back to Default -> switches once and closes previous retained Winlogon handle.
	inputName = "Default"
	if switched := tracker.syncInputDesktopWithOps(ops, func() { beforeCalls++ }); !switched {
		t.Fatalf("expected transition back to Default")
	}
	if beforeCalls != 2 || setCalls != 2 {
		t.Fatalf("expected beforeCalls=2 setCalls=2, got before=%d set=%d", beforeCalls, setCalls)
	}
	if !closedByHandle[firstAttached] {
		t.Fatalf("expected previous retained handle %d to be closed after switch", firstAttached)
	}
	if closedByHandle[tracker.attachedHandle] {
		t.Fatalf("current attached handle %d must remain open", tracker.attachedHandle)
	}
}

import { create } from "zustand"
import type { GuideSection } from "../components/guide-steps"

const NAV_KEY = "fs-nav-collapsed"
const SESSION_PANEL_KEY = "fs-session-panel-collapsed"
const COMMANDER_PANEL_KEY = "fs-commander-panel-collapsed"
const SIDE_PANEL_KEY = "fs-side-panel-open"
const RUN_VIEW_MODE_KEY = "fs-run-view-mode"

export type RunViewMode = "decision" | "transcript"

function loadRunViewMode(): RunViewMode {
  return localStorage.getItem(RUN_VIEW_MODE_KEY) === "transcript" ? "transcript" : "decision"
}

interface LayoutState {
  navCollapsed: boolean
  sessionPanelCollapsed: boolean
  commanderPanelCollapsed: boolean
  sidePanelOpen: boolean
  runViewMode: RunViewMode
  guideTourOpen: boolean
  guideTourSection: GuideSection | null
  toggleNav: () => void
  toggleSessionPanel: () => void
  toggleCommanderPanel: () => void
  toggleSidePanel: () => void
  setSidePanelOpen: (open: boolean) => void
  setRunViewMode: (mode: RunViewMode) => void
  toggleRunViewMode: () => void
  startGuideTour: (section?: GuideSection | null) => void
  stopGuideTour: () => void
}

export const useLayoutStore = create<LayoutState>((set) => ({
  navCollapsed: localStorage.getItem(NAV_KEY) === "true",
  sessionPanelCollapsed: localStorage.getItem(SESSION_PANEL_KEY) === "true",
  commanderPanelCollapsed: localStorage.getItem(COMMANDER_PANEL_KEY) === "true",
  sidePanelOpen: localStorage.getItem(SIDE_PANEL_KEY) === "true",
  runViewMode: loadRunViewMode(),
  guideTourOpen: false,
  guideTourSection: null,

  startGuideTour(section) {
    set({ guideTourOpen: true, guideTourSection: section ?? null })
  },

  stopGuideTour() {
    set({ guideTourOpen: false, guideTourSection: null })
  },

  toggleNav() {
    set((state) => {
      const next = !state.navCollapsed
      localStorage.setItem(NAV_KEY, String(next))
      return { navCollapsed: next }
    })
  },

  toggleSessionPanel() {
    set((state) => {
      const next = !state.sessionPanelCollapsed
      localStorage.setItem(SESSION_PANEL_KEY, String(next))
      return { sessionPanelCollapsed: next }
    })
  },

  toggleCommanderPanel() {
    set((state) => {
      const next = !state.commanderPanelCollapsed
      localStorage.setItem(COMMANDER_PANEL_KEY, String(next))
      return { commanderPanelCollapsed: next }
    })
  },

  toggleSidePanel() {
    set((state) => {
      const next = !state.sidePanelOpen
      localStorage.setItem(SIDE_PANEL_KEY, String(next))
      return { sidePanelOpen: next }
    })
  },

  setSidePanelOpen(open) {
    localStorage.setItem(SIDE_PANEL_KEY, String(open))
    set({ sidePanelOpen: open })
  },

  setRunViewMode(mode) {
    localStorage.setItem(RUN_VIEW_MODE_KEY, mode)
    set({ runViewMode: mode })
  },

  toggleRunViewMode() {
    set((state) => {
      const next: RunViewMode = state.runViewMode === "decision" ? "transcript" : "decision"
      localStorage.setItem(RUN_VIEW_MODE_KEY, next)
      return { runViewMode: next }
    })
  },
}))

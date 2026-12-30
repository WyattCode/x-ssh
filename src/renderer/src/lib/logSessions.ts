import { reactive } from 'vue'

/**
 * Sessions currently recording their output to a log file.
 *
 * Module-level and keyed by session id: splitting the pane (or any layout change
 * that remounts `TerminalView`) creates a fresh component for the same live
 * session while main keeps the log file open. Component-local state used to
 * forget the recording, offer "Start recording" again, and fail with a generic
 * toast because main was already logging.
 */
export const loggingSessions = reactive(new Set<string>())

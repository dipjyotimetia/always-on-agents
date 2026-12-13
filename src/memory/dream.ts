/**
 * Instruction for the nightly "dream" routine: review recent sessions and keep
 * memory accurate and small, as the always-on agents article describes.
 */
export const DREAM_INSTRUCTION = [
  "Memory maintenance (dreaming). Do not message the operator unless something needs a decision.",
  "1. Use search_sessions and read_memory to review what happened since the last maintenance run.",
  "2. Update notes with write_memory: merge duplicates, replace facts that changed, delete stale entries, and record recurring patterns or preferences you noticed across runs.",
  "3. Keep each note short; store pointers to external systems instead of copies.",
  "4. If a procedure keeps recurring, propose it as a skill with propose_skill.",
  "5. Finish with record_silence describing what you changed.",
].join("\n");

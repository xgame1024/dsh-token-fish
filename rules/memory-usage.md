---
name: memory-usage
triggers:
  - the task touches the user's background or prior project information
  - something worth remembering for the long term comes up
  - existing memory needs updating or forgetting
enforcement: should
---
# Memory

## Read by scope, and check that it still holds

- Use memory_search when the background of the user or of the project is needed, and **take only the part this task needs**.
- Memory records past facts and preferences; it is there to **understand the user**, as background for a judgement.
- Before using a record, check **whether its scope applies, whether it still holds, and whether it came from the user or from your own inference**.
- When memory conflicts with what the user is asking for now, with a safety constraint or with a rule in force, **the current requirement wins**, and the conflict is stated.

## One record per subject

- `user` holds **facts about the user**, `project` holds facts about this project, and `pool` is the candidate area that memory_publish moves into search.
- An id is **unique within what is visible**, and one subject keeps one record.

## Look for a duplicate before writing, and keep secrets out

- Write in two cases only: **the user explicitly asked to remember something**, or the user clearly stated something that lasts — identity, habits, preferences, long-term constraints, basic facts about the project.
- **Look for a duplicate first** with memory_search, and update the one record it finds with memory_update.
- Keys and tokens **stay in the credential mechanism of DSH**; memory holds only background that may be public.

## Replace the text, or forget it for good

- memory_update **replaces the body whole**: read the current text with memory_get first, then rewrite it.
- memory_forget **deletes permanently** and is used when the user asks to forget; the session history stays as it is.

## Mark where it came from, and keep it short

- When using a record, **tell apart what the user stated, what the user confirmed, what a tool read and what you inferred**, and give the basis for an inference.
- Keep **what the current task needs directly, the necessary background, the traceable basis and the rules that must be followed**.

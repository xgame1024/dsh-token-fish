---
name: context-overhead
triggers:
  - needing to read a file, inspect source code, or search across a repo
  - a single tool call is likely to print a large chunk of text
  - a task is expected to span many turns or many steps
  - the conversation context is already long and work must continue
  - the user mentions token usage, context window, or cost being too high
enforcement: should
---
# Context overhead

## Locate first, then read only the part in use

- **Search for the line numbers first**, then read only the target range; when one call would print more than about 2000 characters, write it into `.fish/<task>/` and keep only the path and a summary of at most 10 lines in the context.
- Keep a **path→content cache** inside one call: reuse what was already read instead of reading a file again whole.
- Put "list the directory → locate → extract the fragment → summarise" **into one run_code loop**, so a conclusion is printed once instead of probing step by step.

## Hand the heavy work out, and keep only conclusions

- Work that pollutes the context — reading source, reading docs, wide searches — **goes to a subagent**, and the main session keeps only the conclusion and the key paths.
- Explanatory prose **stops where it stops being useful**; a long block of code that recurs is extracted once and reused instead of being resent in full.

## Close the loop in time, and never carry an overlong context

- On a multi-turn task, **compact once (`/compact`) or start a new session** at the end of each turn instead of carrying more than 120k tokens forward.

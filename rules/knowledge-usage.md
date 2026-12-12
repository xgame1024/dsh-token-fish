---
name: knowledge-usage
triggers:
  - needing professional facts, prior conclusions or project technical details
  - keeping a research note, plan or document for later reuse
enforcement: should
---
# Knowledge

## Work out which layer the knowledge belongs in

- Knowledge holds professional facts, technical principles and research evidence: it is **reference material for a judgement**, and whether it applies is decided by the task at hand once it has been read.
- `pool` is the candidate area, and **knowledge_create writes there**; global and project are the published libraries, and knowledge_publish moves a candidate into one of them.
- Publishing **moves a file**: run it with confirm: true once the user agrees, and use knowledge_update when a document of that name is already published.

## Find the one copy that is needed

- **Search** when professional background, an earlier research conclusion or project technical detail is needed; a chat or a general-knowledge task goes straight ahead.
- Locate by **task subject, project scope, tags, title and section, update time and validity**.
- The runtime context gives **a title-level index**; fetch the body with knowledge_search or knowledge_get, and base the work on what was fetched.

## Mark the source, the conclusion and the reach of both

- For an important technical conclusion, prefer **official documentation, standards and a reproducible experiment**; when one subject has several versions, confirm which one this task needs.
- When writing, **mark separately** what a source states directly, what follows from it, what rests on experience and what is still an unverified assumption.
- For anything that can change, write down **version, date and conditions**, including interface frameworks, regulations, industry data, standards and pricing terms.

## Update what has expired, keep conflicting claims side by side

- **Check how current it is** before using knowledge, and update it in place with knowledge_update once it has expired, keeping one record.
- When it disagrees with current authoritative information or with something the user has just said, **name the point of conflict**, check sources, publication dates, versions and conditions, and verify it again when that is needed.
- A conflict that cannot be settled **keeps both claims side by side**, each with its own conditions; two conclusions that hold under different conditions are compared after the conditions are aligned.

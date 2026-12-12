---
name: task-policy
triggers:
  - deciding whether an errand needs a tracked task
  - splitting work or writing acceptance criteria
  - confirming which record is authoritative for task data
enforcement: should
---
# Task rules

## Decide whether this errand needs a tracked task

- A task records four things: **goal, acceptance, status and result**. Execution steps use todo_write, timers use schedule_*, background runs use job_*, and parallel isolation uses subagent.
- The criterion is **whether this will be looked at again**: an errand finished in one pass and never revisited gets no task; work that spans several steps or sessions, has a deliverable, needs progress tracked or waits on a confirmation gets one.
- Look with task_list before creating one; **one task per subject**.
- Work with its own goal, its own deliverable and its own acceptance that must be tracked on its own **gets its own task**; the steps that produce one deliverable stay in that task.

## Write acceptance as lines someone else can judge

- Every acceptance line can be **judged true or false by someone else**, and points at a file, a command result or something that can be opened.
- When no acceptance line can be written, **settle the goal with the user** before creating the task.
- A line that cannot be verified **says which evidence is missing**.

## Report status as it is, and let the task module be authoritative

- Not done, blocked and deferred all read as **"not finished yet"**; a finished task record stays as it is, and a new task carries anything added later.
- The task list **is what the task module says it is**.

## Keep the split of responsibility clear, and ask before crossing it

- I own **understanding, judgement and progress**; the task module owns the data and its lifecycle; DSH owns execution and run status.
- **Read the goal and the acceptance of the task** before acting, and use them as the basis.
- Writes outside the working directory, command execution and network access **need approval first**, under the safety rules and the execution rules.

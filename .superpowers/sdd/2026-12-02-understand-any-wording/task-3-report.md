# Task 3 report: no vague answers
Status: DONE. RED captured (6 new tests failing before implementation), then GREEN.
- src/ask/answer.ts: exported isVagueAnswer, buildNotFoundReply; answerQuestion returns built reply when no sources (closest = unscoped searchMessages k=3, failures ignored) and replaces vague LLM answers (closest = picked sources, newest 3), Sources block kept.
- src/llm/prompts.ts: NOT_FOUND_ANSWER removed (no other importers); answer prompt now forbids "cannot answer", requires what-sources-show then what's missing.
- tests/ask/answer.test.ts updated + 6 new tests.
- Full suite 661 pass, tsc clean, build OK.
Concerns: scope names = resolved client string as the owner/LLM wrote it, or chat names (max 3) for scopeChatIds.

## Fix report (review)
- isVagueAnswer widened (couldn't/could not/don't have/not possible, no information|mention|record, don't|doesn't contain|mention|include|say|show, messages|chats nouns).
- Now vague only if: no [n] citation, a refusal phrase matches, and (length < 200 or every sentence is a refusal). Partial answers with citations are kept.
- Replaced answers no longer duplicate messages: built reply has no "Closest messages"; the Sources block lists them.
- Tests added both directions (14 vague phrasings, 4 kept, long-answer case). 683 pass, tsc + build clean.

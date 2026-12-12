# Russian L0 proofreading benchmark

## Recommendation

Choose **QA focus · two passes on isolated speakers** in **Proofread before inserting**, enable **Include audio**, save the OpenRouter key and reload the task. Click **Gold Draft** before editing. The same action prepares and inserts a single draft. The isolated Hydrogen mode runs just the first pass at lower cost. All paid modes are opt-in.

**The 3.5% target is unmet.** The recommended variant reduced 1,549 errors to 1,299. On this corpus 3.5% allows at most 912. Another 387 net word corrections would be needed. That is about 11 per review.

The second pass listens to isolated audio with the first draft and two ASR hypotheses. It proposes short, uniquely anchored corrections for obvious recognition errors, foreign words and tags, direct speech capitalization and spelling. Gold checks proposed spans, rejects conflicts, protects annotations and screens the combined result against the original. It leaves disputed fillers such as да versus м-да out of the second pass. All L2 words still count in the score.

## Measurement

The December 2026 run used 36 reviewed tasks, 27 distinct source groups, 144 speaker tracks, 2,982 generated rows and 26,076 L2 reference words. The cached draft used `local-unified-v3-2026-12-10-r1`. Every live comparison used original speaker clips and L0 or ASR text with anonymous identifiers. Neither L1 nor L2 was a model input. The word-level experiment below used other groups' L2 labels locally for training.

The scorer strips markup per row, folds case and ё, then aligns word streams in time order separately for each speaker. Pooled WER is edit distance divided by total reference words. It misses most punctuation, case, speech markup and timing changes. Exact tagged words require the same aligned word and language code. Wrong tags count extra or mismatched tagged words, including spelling mismatches. L2 sometimes differs from written conventions for names or foreign words, so this measures agreement with reviewers.

| Variant | All WER | Additional 28 | Separate sources 25 | Correct Latin words / 178 | Correct tagged words / 118 | Wrong tagged words |
|---|---:|---:|---:|---:|---:|---:|
| Generated L0 | 5.94% | 5.77% | 5.88% | 46 | 8 | 50 |
| Mixed Hydrogen | 5.17% | 5.17% | 5.33% | 104 | 53 | 45 |
| Isolated language specialist before repeat checks | 5.16% | 5.13% | 5.28% | 112 | 60 | 32 |
| Three models with confidence voting | 5.32% | 5.31% | 5.47% | 107 | 59 | 34 |
| Panel with evidence and repetition checks | 5.04% | 5.09% | 5.23% | 110 | 61 | 37 |
| Isolated Hydrogen with local checks | 5.03% | 5.09% | 5.23% | 114 | 62 | 32 |
| QA focus | **4.98%** | **5.03%** | **5.17%** | **114** | **62** | **32** |

The separate-source comparison removes three additional tasks sharing recordings with development. QA focus corrected 238 positions and worsened 99 on 19,512 separate-source words. It beat raw on 18 of 19 source groups and lost on one. On those groups the WER reduction versus raw was 0.71 percentage points, with a descriptive 95% interval of 0.47 to 0.99. Against isolated Hydrogen, seven groups improved, one worsened and eleven tied. Intervals use 20,000 paired resamples of whole source groups. Policies were compared on this corpus during development. A prospective test on new sessions is still needed.

Across all tasks the recommended mode changed 324 rows, corrected 376 positions and worsened 126. Case-sensitive WER went from 7.09% to 6.12%. The eight mechanically detectable unbalanced markup cases fell to zero. There were no detected lowercase direct-speech openings after a colon in the baseline sample. Capitalization and the nonstandard spelling of кринжовый have regression fixtures. The measured WER gain cannot be credited to capitalization.

Both isolated Hydrogen and QA focus matched the 15 tagged instances of that's, wild and crazy, six instances of стыдоба and one кринжовое. The raw draft matched five of these 22 occurrences when tags were required. These examples were known during development. The second pass helped with other errors such as грильяш → грильяж and Кофетерий → Кафетерий. It also made questionable changes such as детская → одесская. Across 27 source groups it improved eight, worsened one and tied on 18. It gave no net gain on foreign tags and added one extra Latin word. Review short switches, ambiguous names and non-English tags by ear.

The initial isolated policy accepted screened edits with a confidence of 85 or above. That gave 5.06% WER. The current policy requires a score above 90 for ordinary lexical changes, retaining the 85 threshold for language changes and surface corrections. It also checks nearby exact repetitions of a Cyrillic term in an English tag after the spelling is corrected. The repetition rule fixed two words in one task, so its general effect is unknown. Scores are model self-ratings and are not calibrated probabilities.

## Why gains are limited

The [foreign speech testbed](SWITCH-TESTBED.md) traces the 56 missed tagged words through the prompts, input hypotheses, speaker intervals and acceptance checks. It also compares shorter clips, a dedicated language prompt, removal of ASR hints and removal of audio on four diagnostic reviews. Those comparisons are excluded from the shipped pipeline.

- **Substitutions dominate.** QA focus had 756 substitutions, 372 missing words and 171 extra words. The single-pass isolated draft had 768 substitutions, 373 missing words and 170 extra words. A heuristic classification found 406 errors involving fillers or short replies and 307 more involving a token of at most two letters. The remaining 598 included 92 Latin-script cases, 19 number cases and 487 other errors. Short tokens include genuine words as well as fragments.
- **The specialists make correlated mistakes.** On separate sources the judge's speech-only decisions fixed 25 word errors while creating 61 in single-row substitutions against the language specialist. The updated panel requires support from the language specialist for ordinary Russian lexical edits and both specialists for lower confidence changes. The judge still has a veto.
- **Coverage matters.** Even selecting complete rows from the original, local, language and speech hypotheses with L2 available would still leave 1,166 errors (4.47%). A separate blind transcription on nine tasks produced useful alternatives but also dropped real speech. Short, higher-effort Neon audits on eleven completed comparisons scored 6.05% versus 5.68% for the original screened panel. One more audit hit its output limit. A focused fourth language pass changed the original panel by only one net error at confidence 95. A separate Neon text check across all 36 tasks, at confidence 90, added one net error to the initial isolated drafts. These exploratory passes are excluded from production.
- **Word-level choices are difficult to rank.** A local six-fold experiment grouped by source tested 5,684 edit candidates. Accepting edits shared by both side recognizers gave 5.56%. A gradient-boosted selector accepting positive predicted gains gave 5.04%. Selecting beneficial edits with reference access gave 3.32%. The hindsight comparison uses a greedy conflict filter. It cannot be used for new tasks.

### Independent acoustic evidence

A local lexical GigaAM-v3 CTC checkpoint produced frame probabilities for all 2,982 clips. For each within-row alternative, the forward algorithm sums the probability of all CTC paths spelling that alternative and compares it with keeping the row. The alphabet contains Russian letters and space. This signal cannot adjudicate English spelling and excludes most punctuation. The independent pass increased the number of candidate spans to 7,794 and improved the greedy hindsight result to 800 errors (3.07%). A six-fold selector using the acoustic features and clipped gain labels introduced nine net errors (5.06%). This experiment is offline only. No change was made to the shipped model or on-device inference.

### Candidate coverage and review effort

Of the 768 substitutions, 456 had no correct word at the aligned reference position in any of the raw, language, speech, judge, timing or original transcripts. The same was true for 239 of 373 omitted words, including 105 of 153 missing fillers and replies. Just nine missing words were in L2 rows entirely outside the padded speaker clips. Overlap does not establish that the specific word was audible. Taking additional mixed-audio edits wherever the isolated draft left the words alone saved six errors overall but added five on separate recordings.

The submitted L1 transcripts differed from L2 by 830 words (3.18%). The isolated drafts shared 473 aligned substitutions or omissions and 60 extra words with L1. Raw drafts were 944 word edits from L1 and isolated drafts were 951 edits away. Historical L1 was produced under an earlier workflow. Neither comparison measures editing time. The shared source recordings were separate chunks and cannot establish how often reviewers agree on identical audio.

The first three-timestamp policy flagged 53 rows across 24 tasks and located 21 of 61 rows with a Latin spelling or foreign tag discrepancy. The current ranking also prioritizes multiword foreign speech, non-English or unspecified tags and Latin words with conflicting tags. It flagged 56 rows across 25 tasks, 39 with a word or tag discrepancy and 27 with a Latin spelling or tag discrepancy. On the 25 separate-source tasks the corresponding counts were 36 flagged, 24 with any discrepancy and 16 of 45 language discrepancies found. For this estimate, insertions are assigned to the next word's row, or the preceding one at the end of the lane. The status shows the original timestamps without sending another request. A disagreement can be a name or an ordinary Russian loanword.

The explicit QA examples were scored by aligned position. Isolated Hydrogen matched all 15 English words and tags (two instances of that's, six of wild and seven of crazy), all six occurrences of стыдоба and one of кринжовое. Raw had four correct English word-and-tag pairs and one correct Russian word in this subset. The examples have been seen during development. Across the whole corpus only 62 of 106 English-tagged words matched both spelling and tag, with 29 extra or mismatched English-tagged words. The 12 other tagged reference words had no exact spelling plus language match. Some involve phonetic Cyrillic versus Latin spelling or a missing language code.

The row-size diagnostic attributes each error to its draft word. A missing word uses the next draft word or the last word if the gap ends a track. The 870 single-word rows accounted for 95 errors. Two-to-four-word rows contained 1,915 words and accounted for 189 errors. Longer rows contained 23,088 words and accounted for 1,027 errors. Even a perfect short-row pass fixing all 284 attributed errors would leave 1,027 errors (3.94%). The allocation of gaps near row boundaries is approximate.

### Decoder confidence pilot

An instrumented local Chromium run on 12 short tasks from eight sources replayed 429 of 440 rows identically under greedy decoding. Confidence was projected only onto matching words. Ranking by the lowest token log probability per word, the lowest 10% of 3,730 scored words found 81 of 218 word errors (21.7% precision, 37.2% recall). Omitted words have no token to rank. Single-token alternatives contained the correct replacement in just 24 substitutions. Adding confidence features to the word selector at a zero gain threshold produced 222 errors versus 223 without the features and 218 with no selector. No change to production decoding was warranted.

### Searching for speech absent from every draft

The local gap experiment tries short Russian words at every position of an all-Cyrillic clip, including boundaries. It reuses CTC forward and backward probabilities to sum all paths spelling the new sequence. The second score comes from the pinned timing recognizer, with case folded and silent annotations merged into blank. Its frame probabilities matched the original sample intervals for all 2,982 rows. The timing recognizer also supplies information to the draft decoder, so these two votes cannot be treated as independent of the draft.

Single-edit gains overstated the benefit. At a log likelihood gain above three in both models, 12 of 18 individual insertions helped, four hurt and two were neutral. Seven different placements fixed the same missing word in a single repeated phrase. Applying all 18 changes together increased errors from 1,311 to 1,320. Merging equivalent placements reduced the 18 changes to ten, yielding 1,312 errors. A threshold of four left six changes and only one net improvement. Neither rule was enabled.

The timing model alone as an extra feature source yielded 8,289 proposals. The six-fold selector at zero predicted gain tied the original 1,311 errors. Adding the lexical scores and gap candidates produced 12,020 options with 1,322 errors after selection. Allowing the selector to see L2 and take only beneficial changes gave 762 errors (2.92%). That last number measures candidate coverage with hindsight. It cannot be obtained by the tested selectors on new speech.

Merging equivalent changes before pooling recognizer votes reduced the candidate count to 11,902. The selector accepted 17 edits for 1,316 errors (5.05%), including 1,023 errors on separate recordings (5.24%). The corresponding hindsight experiment produced 744 errors (2.85%) after 542 edits, including 567 errors on separate recordings (2.91%). The classifier was trained with labels from other recording groups only. Hindsight uses the same recording's L2. These are normalized stream experiments that do not render annotations or produce an editor-ready draft.

### Scoring alternative words against the speaker audio

The local contrastive experiment compares the isolated Hydrogen draft with individual edits of up to four Russian words in the same row. The edit has to map back to the original surface text. Rows containing a foreign speech tag or ASCII Latin letters are excluded. It skips replacements that cross punctuation or protected annotations. This produced 8,304 contrasts on 2,118 rows. No L1 or L2 text enters these contrasts.

The benchmark runs the pinned audio encoder on each isolated row with the saved timing trace. It then uses the merged v3 decoder in BF16 to score each possible continuation, including the stop token, while holding the audio and greedy CTC prompt constant. The sum of log probabilities for the alternative minus that for the draft is the decoder vote. Both texts are supplied in full for scoring. This is a local research approximation using SciPy resampling, CPU or CUDA ONNX Runtime and unquantized decoder weights. The browser uses its own audio frontend and quantized decoder. Both decoders share the same underlying model and hint, so agreement is weak evidence of correctness.

Scoring each proposed change separately against the whole speaker stream, 483 of the 8,304 changes helped, 6,806 hurt and 1,015 were neutral. The decoder preferred 331 alternatives. Only 83 helped, 180 hurt and 68 were neutral. Summing helpful changes alone gave 85 fewer word errors, out of 502 across the full pool. This sum can count incompatible alternatives or several ways to fix one error. It diagnoses how many helpful proposals were rejected. It is not a WER prediction. Increasing the required log probability advantage to five left 16 helpful and 31 harmful edits.

After resolving conflicting edits, taking the decoder's preferred wording directly made 270 changes and raised WER to 5.30% (1,383 errors). It helped four source groups and hurt 19. A six-fold comparison held the 11,902 candidates, labels and recording groups fixed. The selector without decoder scores made 17 changes for 1,316 errors. Adding decoder scores made 41 changes for 1,314 errors (5.04%), improving six groups and worsening nine relative to the isolated draft. Separate sources tied at 1,020 errors. The top 100 ranked changes still included 41 harmful and only 37 helpful proposals. A threshold of 0.25 reduced the selector to two changes and one net saved word, with no gain on separate sources. Neither policy was shipped.

### Foreign term recovery

Of the 29 English-tagged Latin words that were lexically wrong or missing, 20 were absent everywhere in their task's original, generated, timing and specialist transcripts. Another 11 English words were already spelled as in L2 but had a different or missing language tag.

An exploratory second pass used Gemini 4 Neon on relevant isolated clips with adjacent rows and anonymous dialogue context. It returned exact spans labeled as language switches, names or Russian loans. A medium-effort pilot hit the output limit on one task. The complete comparison used low effort for all 36 tasks, skipping the request when no candidate clips were found. At confidence 90 it recovered 125 of 178 Latin words, but unmatched Latin tokens rose from 36 to 59, wrong tagged words rose from 32 to 34 and WER rose to 5.05%. At confidence 98 it reached 119 correct Latin words, 63 correct tagged words and 28 wrong tagged words. That threshold saved five word errors overall (5.01%) and two on separate sources (5.22%). Only two of 27 sources improved, one worsened and 24 tied. The paired 95% interval for the reduction was −0.008 to 0.053 percentage points. The extra call remains experimental.

Six additional offline combinations checked the same cached Neon suggestions against the speech pass, mixed Hydrogen, panel decisions or ASR spellings in the same row. The strongest observed combination accepted switch or name suggestions at confidence 90 when confirmed by the speech pass or ASR spelling, or at 98 without confirmation. It matched 122 of 178 Latin words, with 40 unmatched Latin words, 63 correct tagged words and 28 wrong tagged words. It saved five errors overall and two on separate sources. Four source groups improved, one worsened and 22 tied. The paired 95% interval for improvement ranged from −0.030 to 0.063 percentage points before accounting for comparison of multiple rules. This did not warrant adding paid calls.

### Transfer from historical recordings

The local history builder verified task and recording metadata, L2 annotation IDs and normalized text, excluding protected recordings and their parents. It paired 93,818 historical rows from 4,381 tasks with the timing recognizer and original ASR, giving 1,873,054 L2 words for frequency, three-word context and recognition-confusion counts. Development used 3,042 historical rows with saved LFM3 drafts to fit a gradient-boosted model of the net change in word errors. The 2,807-row historical holdout and 36 current reviews were excluded from fitting. Historical clips and model versions differ from the live four-speaker workflow.

| Applied to | Before | With historical statistics | Without historical statistics |
|---|---:|---:|---:|
| Historical two-speaker holdout | 2,935 | 2,888 | 2,931 |
| Current four-speaker raw draft | 1,549 | 1,586 | 1,578 |
| Current isolated Hydrogen | 1,311 | 1,358 | 1,345 |

These are pooled errors for normalized Russian alternatives at a positive predicted gain. The two-speaker benefit reversed on the target. Timing WER rose from 8.52% on the historical holdout to 11.9% on current tasks. Original ASR WER fell from 25.53% to 16.7%. Latin words were 0.073% of historical training words versus 0.68% on current tasks. These differences are consistent with poor transfer. Using the historical model to veto low-rated Russian specialist edits also increased errors. A separate six-fold diagnostic trained on other target groups found no improvement either. The historical selector is excluded from production.

### Frozen recognizers and small edit models

The local multilingual GigaAM large checkpoint supports Latin and Cyrillic. Its greedy output on 2,982 clips produced 23 tokens containing ASCII Latin letters, none correct at the aligned reference position. Adding four log units to each Latin character produced 237 such tokens, only two correct and both already present. The three highest remaining peaks of Latin probability per task found zero additional rows with a language discrepancy. Adding its hypotheses and likelihoods to the six-fold selector increased the pool to 13,790 options. The resulting 1,319 errors exceeded the 1,311 baseline despite a greedy hindsight score of 737. This checkpoint is excluded from production.

The transfer test froze the ASR models and used the same Russian lexical CTC checkpoint for the old and current clips. Alternatives of up to three Russian words came from that recognizer or the timing transcript. The zero-shot rule required agreement between both sources and an acoustic advantage at two score scales. Two small edit models used acoustic evidence, agreement, lengths, repetitions and filler indicators. There are no task identifiers or word identities in their inputs. Training used 4,102 proposals from 2,934 historical development clips, with 640 beneficial, 2,853 harmful and 609 neutral. The holdout comprised 2,723 historical clips with 32,976 words. The historical diagnostic restricted duration to 0.02–40 seconds and used the existing L2 clip boundaries. Current evaluation used all 36 reviews, L0 boundaries and complete speaker streams. The historical holdout tests transfer of the correction model, not end-to-end accuracy on unseen tasks.

| Edit policy | Two-speaker holdout errors | Current errors | Separate current sources |
|---|---:|---:|---:|
| Before edits | 2,183 | 1,311 | 1,020 |
| Zero-shot agreement, score above 0 | 2,151 | 1,399 | 1,087 |
| Zero-shot agreement, score above 3 | 2,145 | 1,312 | 1,021 |
| Gradient boosting, positive predicted gain | 2,151 | 1,424 | 1,108 |
| Logistic regression, positive predicted gain | 2,156 | 1,389 | 1,080 |

The adaptation variant used only the original eight reviews for current-project training and excluded all related source groups from scoring. The proportion of beneficial proposals fell from 640/4,102 (15.6%) in the historical development clips to 40/673 (5.9%) on the eight recent reviews. The reviewers, task type, segmentation and starting drafts differ, so this is not an isolated effect of speaker count.

On the other 25 reviews, with 19,512 words from 19 sources, a small logistic model recalibrating the two historical scores and agreement accepted 13 changes, saving two errors (1,018 vs 1,020). Four sources improved and three worsened. A logistic model trained on the recent eight alone tied the same error count after ten changes. Pooling historical and recent examples directly increased errors by 39 with logistic regression and 52 with boosting. These are exploratory comparisons on known recordings. The two-word gain does not establish a general advantage or justify automatic edits. Keep the recognizers frozen and validate any new calibration on later projects before enabling it.

### Audio-only term inventory

Hydrogen heard anonymous speaker clips with times and no transcript. It proposed original words, phonetic spellings and roles. Five initial medium-effort reviews reached the response limit. The complete comparison used low effort and a larger output allowance for all 36 reviews. Replacing unique phonetic matches recovered 12 more Latin words but added 37 unmatched Latin words and 23 word errors. Restricting to English switches recovered three more exact tagged words but raised wrong tags from 32 to 44. Requiring the independent audio inventory to support the term and role in a Neon suggestion saved three errors on the initial eight tasks. It saved one overall and added two on separate sources. It matched 120 of 178 Latin words, with 46 unmatched, and 63 of 118 tagged words, with 28 wrong. None of these policies were enabled.

### Short listening test

On the eight development tasks, Hydrogen compared shuffled alternatives at 776 disputed positions in short speaker clips. Questions included a focus time, left and right context, and an abstention option. Only 64 alternatives reduced word errors in isolation. At confidence 95 the model made 41 changes and increased errors from 243 to 270 (4.78% to 5.31%). Even requiring corroboration from two draft sources added one net error. The experiment stopped after development. No extra production call was added.

## Cost and scope

The authorized panel experiment and ablations used about $8.12 of $12 including the cue test and billed incomplete outputs. Three unresolved cue reservations bring the conservative total to $8.50. Cached mixed-audio runs were from an earlier comparison. On the successful production-path calls, isolated Hydrogen averaged $0.0341 per task with a maximum of $0.0702. The panel averaged $0.0721 with a maximum of $0.1406. Mean summed provider time per task was about 26 and 57 seconds respectively, excluding local drafting and editor work. QA focus averaged $0.0612 with a maximum of $0.1212 and 48 seconds mean summed provider time. The shared per-task proofreading cap remains $0.50.

Paid proofreading uses a shared ledger in extension storage indexed by a local hash of the native task identity. It serializes reservations across tabs before requests, constrains provider prices and output length, and settles reported charges rounded up to microdollars. Missing usage keeps the reservation. The $0.50 check uses a conservative input estimate and assumes provider rates and token accounting stay within those limits. It is local to one browser profile and covers proofreading calls only. It cannot enforce an account-wide cap across profiles, reinstalls or other services.

## Offline reproduction

Use the original private benchmark folder with its `bench/lib.mjs`, local cached outputs and speaker WAVs. The following commands do not call a provider. The first replays the hashed provider caches and checks both production modes against the derived replay files. Use `--replay` instead of `--verify` to recreate the derived files.

```sh
node --import tsx scripts/bench-proof-panel.mjs <review-directory> --verify
node --import tsx scripts/evaluate-draft-proofreading.mjs <review-directory> --panel --paired
node --import tsx scripts/evaluate-draft-proofreading.mjs <review-directory> --panel --qa --paired
node --import tsx scripts/evaluate-language-review.mjs <review-directory> --qa
node --import tsx scripts/evaluate-qa.mjs <review-directory> --details
node --import tsx scripts/panel-errors.mjs <review-directory>
node --import tsx scripts/evaluate-language-review.mjs <review-directory>
node --import tsx scripts/evaluate-language-review.mjs <review-directory> --separate
node --import tsx --test scripts/test-blind-terms.mjs
node --import tsx scripts/evaluate-draft-proofreading.mjs <review-directory> --panel --terms --term-low --blind-terms --paired
python scripts/evaluate-word-probes.py <review-directory>
node --import tsx scripts/evaluate-draft-proofreading.mjs <review-directory> --panel --blend
node --import tsx scripts/evaluate-draft-proofreading.mjs <review-directory> --panel --terms --term-low --paired
python scripts/evaluate-word-fusion.py <review-directory>
```

The historical study requires the local November archive and unified v2 and v3 prediction folders. Its output includes private words. Use an ignored local cache and keep it outside the extension package.

```sh
python scripts/history_sources.py <historical-root> <review-directory> <private-cache>
python scripts/history_selector.py <private-cache> <review-directory>
python scripts/history_selector.py <private-cache> <review-directory> --control
python scripts/history_screen.py <private-cache> <review-directory> --crossfit
```

For the transfer comparison use the accepted GigaAM combined-b128 epoch 04 checkpoint for both lexical caches. The multilingual comparison uses the large multilingual CTC weights. Both sets of weights are checked by SHA-256. Use the local GigaAM Python environment for caching, then the diagnostic environment for evaluation.

```sh
python scripts/cache-acoustic-evidence.py <historical-root> <combined-checkpoint> <history-scores> --historical
python scripts/cache-acoustic-evidence.py <review-directory> <combined-checkpoint> <lexical-cache> <indices>
python scripts/cache-acoustic-evidence.py <review-directory> <large-multilingual-checkpoint> <multi-cache> <indices>
python scripts/test_transfer_acoustic.py
python scripts/transfer_acoustic.py <historical-root> <history-scores> <review-directory> <lexical-cache>
python scripts/transfer_acoustic.py <historical-root> <history-scores> <review-directory> <lexical-cache> --adapt
python scripts/language_cues.py <multi-cache> <private-cues-file>
node --import tsx scripts/evaluate-language-review.mjs <review-directory> --cues <private-cues-file>
python scripts/evaluate-word-fusion.py <review-directory> --timing <bundle> <timing-cache> --acoustic <lexical-cache> --gaps <gap-cache> --merge-equivalent --multilingual <multi-cache>
```

For the optional decoder pilot, build Gold first and provide a new private trace directory, Playwright Chromium with WebGPU and the pinned model bundle. For the gap study, provide the lexical cache described below and install SentencePiece with the original tokenizer at `~/.cache/gigaam/v3_e2e_ctc_tokenizer.model` or pass `--tokenizer`. Use all 36 indices from 0 through 35 in the timing command.

```sh
node scripts/cache-token-confidence.mjs <review-directory> <bundle> <traces> 8 2 6 19 20 17 18 34 29 28 35 33
node --import tsx scripts/evaluate-token-confidence.mjs <review-directory> <bundle> <traces>
python scripts/evaluate-word-fusion.py <review-directory> --tokens <bundle> <traces>
python scripts/evaluate-word-fusion.py <review-directory> --tokens <bundle> <traces> --control
python scripts/test_ctc_gaps.py
node scripts/cache-token-confidence.mjs <review-directory> <bundle> <timing-cache> --ctc <indices>
python scripts/evaluate-gap-recovery.py <review-directory> <lexical-cache> <gap-cache> --timing <bundle> <timing-cache>
python scripts/evaluate-word-fusion.py <review-directory> --timing <bundle> <timing-cache> --acoustic <lexical-cache> --gaps <gap-cache> --merge-equivalent
```

For contrastive scoring, use an ignored private directory for each cache and the same indices and inputs throughout. The encoder needs ONNX Runtime, NumPy, SoundFile, SciPy and PyTorch. The scorer loads local Python code from the trusted merged v3 model package named `merged`. It needs CUDA PyTorch, Transformers compatible with that package, tokenizers and safetensors. The merged model is separate from the browser bundle.

```sh
python scripts/test_lfm_alternatives.py
python scripts/cache-lfm-embeddings.py <bundle> <review-directory>/audio <timing-cache> <embeddings> <indices>
python scripts/evaluate-word-fusion.py <review-directory> --timing <bundle> <timing-cache> --acoustic <lexical-cache> --gaps <gap-cache> --merge-equivalent --export-lfm <choices>
python scripts/score-lfm-alternatives.py <merged> <bundle> <embeddings> <choices> <scores> <indices>
python scripts/evaluate-word-fusion.py <review-directory> --timing <bundle> <timing-cache> --acoustic <lexical-cache> --gaps <gap-cache> --merge-equivalent --lfm <scores>
node --import tsx scripts/evaluate-draft-proofreading.mjs <review-directory> --panel --terms --term-low --term-votes --paired
```

The Python diagnostic needs NumPy, RapidFuzz and scikit-learn. For the acoustic comparison, use `scripts/cache-acoustic-evidence.py` with the local GigaAM CUDA environment, checkpoint, ignored cache directory and explicit task indices, then pass `--acoustic <cache-directory>` to the Python diagnostic with Numba installed. The evaluator also accepts `--listen`, `--audit`, `--switch` or `--foreign` alongside `--panel` for their cached subsets. Live runs require an explicit task list, `--live`, a local key, permission to share the source material and a budget. Keep private recordings, transcripts, credentials and provider caches outside version control.

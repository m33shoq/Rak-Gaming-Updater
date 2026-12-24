# Reviews curated data and asset maintenance

Some Reviews features enrich Warcraft Logs data with information that WCL does not
provide directly. This document describes how to maintain those curated additions
without introducing runtime network dependencies or fragile name matching.

It is also the master checklist for bringing a new raid tier into Reviews. The
application and WCL server are separate repositories and both may need changes:

- **Updater:** this repository.
- **WCL server:** `../Rak Gaming Announcer/RakGamingUpdater-Server`.

## Quick release checklist

- [ ] Collect representative reports and build an encounter support worksheet.
- [ ] Verify WCL encounter IDs, difficulties, progress, phases, and map IDs.
- [ ] Smoke-test report/fight selection and generic timelines before adding exceptions.
- [ ] Add and document one bundled Encounter Journal portrait per encounter.
- [ ] Audit the global player cooldown catalog for patch/class/item changes.
- [ ] Audit boss casts, interrupts, duplicates, targets, and defaults on every difficulty.
- [ ] Add only evidence-backed boss enrichments and encounter alerts.
- [ ] Build and visually align local replay-map tiles for every raid floor.
- [ ] Validate generic replay data, actor lifecycle, facing, casts, and performance.
- [ ] Add encounter-specific replay extensions only where generic replay is insufficient.
- [ ] Increment every affected cache/protocol version and coordinate server/client changes.
- [ ] Add/update tests, translations, source provenance, and maintainer comments.
- [ ] Run the automated and manual acceptance matrix in attached and detached modes.
- [ ] Remove temporary queries/exports and review both worktrees before committing.
- [ ] Deploy, then smoke-test one old/cached report and one newly uploaded report.

## Design rules

- Treat WCL numeric identifiers as identity. Display names are presentation data and
  can be localized or renamed.
- Keep curated data in a small, explicit manifest close to the feature that consumes
  it.
- Bundle visual assets with the application. Do not hotlink an external CDN from the
  renderer.
- Missing curated data must degrade cleanly. A new encounter should remain usable
  before its artwork or special handling is added.
- Record where every manually sourced asset came from so it can be audited or
  replaced later.
- Keep acquisition and conversion tooling out of the runtime application. These are
  maintenance operations, not user-facing behavior.

## What should work automatically

Do not create encounter-specific configuration merely because a new raid exists.
Start from the generic behavior, inspect real logs, and add exceptions only when the
generic result is incomplete or misleading.

| Area | Generic behavior for a new raid | Expected maintenance |
| --- | --- | --- |
| Reports and fights | WCL supplies fights, difficulty, duration, kill state, progress, phase definitions, and phase transitions. | Validate metadata and unknown difficulty IDs. |
| Pull numbering and progress colors | Derived from WCL fight metadata. | No per-encounter entries. Visually verify cyclic phases and partial pulls. |
| Player cooldown timeline | Uses the global class/item cooldown catalog. | Review it when a patch changes player spells or consumables, not for every boss. |
| Boss timeline | Discovers enemy casts and interrupts automatically. | Inspect noise, duplicate selectors, missing targets, and difficulty-specific IDs. |
| Pull comparison | Reuses the timeline and longest-pull boss data. | Validate ordering, phase lines, deaths, filters, and seeking. |
| Replay actors and casts | Generic WCL replay processing. | Validate actor lifecycle, coordinates, facing, and event volume. |
| Replay map | Has a lower-quality network fallback when assignment metadata is unambiguous. | Bundle and verify raid floors for release-quality support. |
| Encounter art | Text-only header fallback. | Add one local Journal portrait for every encounter. |
| Encounter alerts and special replay mechanics | None. | Add only when a mechanic has a useful, evidence-backed representation. |

## 12.2 Eclipse PTR snapshot (2026-12-24)

[Wago](https://wago.tools/api/builds) listed **12.2.0.71601** for the Eclipse PTR
and **12.1.7.71586** for live Retail. All new DB2 and CASC data uses the PTR build.
Recheck the [patch notes](https://us.forums.blizzard.com/en/wow/t/midnight-eclipse-ptr-development-notes/2437748),
IDs and floors against live logs at launch. WCL lists The Worldcore under zones
59/60 (Retail/PTR) and The Gearhold under 61/62. Early logs call Azhemoth
"Azerite Elemental". Match by encounter ID.

| Encounter | Retail / PTR ID | UiMap / art | Public PTR pull |
| --- | --- | --- | --- |
| Azhemoth | 3540 / 53540 | 2705 / 2238 | [Fight 28](https://www.warcraftlogs.com/reports/jJV1LPXzN3qxKQDv?fight=28) |
| Keth'rezar, Oblivion's Grasp | 3541 / 53541 | 2706 / 2237 | [Fight 32](https://www.warcraftlogs.com/reports/jJV1LPXzN3qxKQDv?fight=32) |
| Forgewatcher Eccutus | 3542 / 53542 | 2708 / 2235 | [Fight 39](https://www.warcraftlogs.com/reports/jJV1LPXzN3qxKQDv?fight=39) |
| Vixilath | 3543 / 53543 | 2707 / 2236 | [Fight 4](https://www.warcraftlogs.com/reports/2tQDpHR7daVmGACy?fight=4) |
| The Oracle | 3544 / 53544 | 2709 / 2234 | [Fight 5](https://www.warcraftlogs.com/reports/2tQDpHR7daVmGACy?fight=5) |
| Gemellus Prime | 3545 / 53545 | 2709 / 2234 | [Fight 6](https://www.warcraftlogs.com/reports/2tQDpHR7daVmGACy?fight=6) |
| Echo of Archaedas | 3546 / 53546 | 2710 / 2233 | [Fight 37](https://www.warcraftlogs.com/reports/fzNdRWjn7bpkaVJm?fight=37) |
| Xal'atath | 3547 / 53547 | 2711 / 2232 | Journal only |
| Noctinaxx | 3549 / 53549 | 2698 / 2225 | [Fight 41](https://www.warcraftlogs.com/reports/jWRw4xkp6mY9nV2h?fight=41) |

- Rebuilt all 17 bundled floors and the fallback index. The eight older floors
  kept identical tiles. Worldcore terrain 3051 uses the full area 17174 for
  UiMap 2705. WMO group 82316 also appears on 2706. Gearhold uses terrain 3086.
  Keep 2713 (art 2249) separate from 2711 despite identical bounds.
  Worldcore floor 2706 shares its ID with Undermine terrain. When an ID
  belongs to both namespaces, use the fight's declared floors to resolve it.
- Checked 42 public pulls in attached and detached timeline components with
  captured WCL data. The first seven Worldcore bosses cover Normal, Heroic and
  Mythic. Noctinaxx covers Heroic only. No phase list was available for these
  pulls. [Raid testing](https://us.forums.blizzard.com/en/wow/t/midnight-eclipse-raid-testing-schedule/2434846/1)
  excluded Xal'atath. Verify her phases and floor changes once logs exist.
- Some Vixilath and Gemellus points reported floor 2705 outside its bounds.
  Relabel only when exactly one other floor in that fight fits on the same
  terrain. [This Eccutus pull](https://www.warcraftlogs.com/reports/VMankGLNCT7yHgK8?fight=28)
  exercises a real 2708 to 2707 transition.
- Early PTR logs classified the first four bosses as ordinary NPCs. The server
  corrects those encounter/NPC pairs for both casts and replay. For Shattering
  Descent and Riftshred, retain timed casts 1311563 and 1318077 and suppress their
  targetless duplicates. Boss cast cache version **11**, replay protocol **32**.
- Checked `Spell.Name_lang` against [Lorrgs 76d7ef3e](https://github.com/gitarrg/lorrgs/tree/76d7ef3eb15a65918817f92050e53f4b8bcc0276/lorgs/data).
  Cooldown cache version **25** includes 26 distinct trinket uses, grouped by
  effect. Across 197 public PTR reports we identified 18 distinct trinket casts,
  including [Rotcrusted Voodoo Doll](https://www.warcraftlogs.com/reports/c7gD9yYnQvMLxVXC?fight=11),
  and two more trinkets via auras. These cover all eight on-use raid trinkets.
  [Live arena logs](https://www.warcraftlogs.com/reports/kATRNF1jBYV4br9f?fight=1)
  confirm the returning Gladiator's Emblem cast (345231). The Twilight version
  uses the same ID. Five dungeon trinkets still need log confirmation for
  their use spells from the item tables.
  - Magnetite Mirror (91352), Fleshrender's Burning Arrow (1323750),
    Homeland Raid Horn (382139).
  - Overflowing Anima Cage (343385), Foreman's Shiny Bucket (1319137).
- [Vial of Animated Blood](https://www.warcraftlogs.com/reports/791ZDMCcjvNfLg6t?fight=22)
  uses self buff 268836. For [Prism of the Endless Cosmos](https://www.warcraftlogs.com/reports/791ZDMCcjvNfLg6t?fight=12),
  one orb applied debuff 1327596 thirteen times. Show the first hit or, if
  there is none, the player's Lingering Power buff (1327671). One filter
  covers both. The timestamp is the first observed effect. The orb lasts
  five seconds and the final buff arrived up to 5.066 seconds after the first
  hit, so group effects for six seconds per player. No effect means no marker.
- [Transcendent Silvermoon Health Potion](https://www.warcraftlogs.com/reports/zgtN9XbBRLWhjdpv?fight=25)
  uses spell 1328021 for both ranks. The six Constructed potions reuse the cast
  names for Recklessness, Liquid Luster, Light's Potential, Rampant Abandon,
  Alluring Nostrum and Zealotry.
- Preserve saved selections for form and talent variants via `CAST_ALIASES`.
  Heroic Leap and Typhoon appeared as 52174 and 61391 in both PTR and live
  samples. Shield Charge casts (385952) and occasional impacts (385954) share
  the old filter. An impact can be the first event when a charge starts before
  the pull. Keep it if there is no matching cast.
- Lorrgs disables racials and externals after registration. Keep existing
  settings and make the new racials and raid haste spells opt-in. Use self
  buffs for Stoneform and Fireblood. Track raid haste by cast so only the
  caster gets an icon. [This Nek'zali kill](https://www.warcraftlogs.com/reports/R3AT7ZxXMWC9v1yB?fight=2)
  has Primal Rage from a pet (264667) and a different hunter (272678).
  Preserve both and attribute the pet cast to its owner.
- Compared ten live kills against the previous server code. Cooldown events
  increased from 6,604 to 6,994 including opt-ins. Boss casts, actor lifecycles
  and replay positions were unchanged.

## 12.1.5 data snapshot (2026-10-15)

The pinned Retail build is **12.1.5.70391**, verified against the `wow` product in
[Wago's build metadata](https://wago.tools/api/builds). This refresh covers the
[12.1.5 content update](https://worldofwarcraft.blizzard.com/en-us/news/24304162)
in both repositories.

- Rebuilt all eight bundled raid floors from the same build. The six existing
  Venomous Abyss/Tidebound Grotto floors retain identical art and bounds.
- Added both Unbinding of Kith'ix floors, UiMap **2669** and **2670**, sharing
  terrain Map **3095**. Their art IDs are **2204** and **2205**. Bounds and `flipY`
  come from that build's `UiMapAssignment`; no encounter offsets are applied.
- Regenerated the full fallback index, including the new unambiguous Silvermoon
  City assignment. Ambiguous/partial assignments remain excluded.
- Added Kith'ix's official 128 x 64 transparent Journal portrait for WCL encounter
  **3513** (Journal encounter **2896**).
- Audited the server cooldown catalog against `SpellName` from the pinned build and
  [Lorrgs commit d306d455](https://github.com/gitarrg/lorrgs/tree/d306d4551e1d0106fc89a1d544e4e5f2df218a10/lorgs/data).
  Explosive Shot (**212431**), Secret Technique (**280719**), and Goremaw's Bite
  (**426591**) are selectable DPS cooldowns, disabled by default like their Lorrgs
  `show=false` definitions. Lightfused Mana Potion (**1236648**) uses the existing
  name-based consumable normalization in Utility. The cooldown cache version is
  now **24**.

The catalog retains older spells for historical reports. Lorrgs display-only
`query=false` entries and its untracked resurrection definitions need no new
cooldown entry; resurrects already use the base fight event stream. The Hunt keeps
its verified cast IDs **370965** and **1246167**, rather than the damage ID **370966**.
The 12.1.5 tuning/talent changes do not require cooldown-duration updates because
Reviews displays observed events rather than predicting cooldowns.

A [public Heroic Kith'ix kill](https://www.warcraftlogs.com/reports/H3ZkGC1qhfTxrDa4?fight=20)
confirms encounter **3513**, difficulty **4**, floor **2669**, and two WCL-provided
phases, "Darkness' Domain" and "Last Light". WCL currently groups this encounter
under zone **53**, The Venomous Abyss, so a separate hardcoded zone is unnecessary.
All 1,834 captured position samples from the opening and final phase lie within
floor 2669's generated bounds; the complete final-phase cast window was checked.
The same report contains 20 Explosive Shot casts under ID **212431**.
The generic boss timeline, phases, and replay remain responsible for the new
encounter. No evidence-backed special alert or replay overlay was required by this
data refresh, and the replay protocol remains unchanged.

Full interactive acceptance in attached/detached views still follows the manual
matrix below; source-asset and report-data checks do not replace that UI pass.

## New raid master checklist

### 1. Collect representative logs

Create a small support worksheet before changing code. For every encounter, record:

- encounter name and WCL `encounterID`;
- known difficulty IDs;
- at least one kill or longest available pull per relevant difficulty;
- one short wipe and one pull that reaches every phase;
- fight `maps { id }` values and map IDs observed on position events;
- phase IDs, names, order, intermission flags, and whether phases repeat;
- Encounter Journal artwork URL;
- boss casts reviewed, target mechanics reviewed, replay reviewed, and final status.

Prefer public reports in committed tests and documentation. Never commit WCL access
tokens, development-bridge descriptors, private report exports, player-identifying
raw combat logs, or OBS/YouTube credentials.

The development query bridge can inspect private reports without adding one-off code.
Start the development app with a working WCL session, put a query and variables in
temporary files, then run:

```powershell
npm.cmd run wcl:query -- .\tmp\new-raid.graphql `
  --variables .\tmp\new-raid.variables.json `
  --out .\tmp\new-raid.result.json
```

Use this initial inventory query:

```graphql
query ReviewNewRaidInventory($reportCode: String!) {
  reportData {
    report(code: $reportCode) {
      code
      title
      startTime
      endTime
      zone {
        id
        name
        encounters {
          id
          name
        }
      }
      phases {
        encounterID
        phases {
          id
          name
          isIntermission
        }
      }
      fights {
        id
        name
        encounterID
        difficulty
        startTime
        endTime
        bossPercentage
        fightPercentage
        kill
        phaseTransitions {
          id
          startTime
        }
        maps {
          id
        }
      }
    }
  }
}
```

The encounter ID, fight ID, NPC game ID, zone ID, terrain map ID, UI map ID, spell
ID, and Encounter Journal ID are different namespaces. Keep column names explicit in
notes and code.

### 2. Validate report and fight selection

The server query lives in
`RakGamingUpdater-Server/src/api/wcl/queries.ts`, and normalization is in
`RakGamingUpdater-Server/src/api/wcl/reports.ts`. A normal raid should require no
new fields.

For each difficulty and encounter, verify:

- reports group under the correct day and fights group by encounter/difficulty;
- newest pulls appear first while pull numbers remain chronological;
- difficulty abbreviations are correct; an unknown ID must remain `[id]` until its
  meaning is confirmed and added to `ReviewWclSelectors.vue`;
- `fightPercentage` drives remaining-health color and `bossPercentage` is only the
  compatibility fallback;
- kills are visually distinct from wipes;
- phase and intermission labels follow WCL definitions, including repeated phases;
- switching reports clears stale fights, streams, timeline state, and replay state;
- custom WCL report URLs can select a report and optional fight; and
- private reports work through the normal authenticated flow.

If WCL metadata is wrong or missing, first confirm it on more than one report and
difficulty. Prefer a safe generic fallback over a raid-wide hardcode.

### 3. Add encounter artwork

Follow the detailed [encounter-art workflow](#encounter-artwork-in-the-fight-selector)
for every encounter. Artwork is the only expected per-encounter UI entry for an
otherwise generic raid.

### 4. Review the player cooldown catalog for the patch

The catalog is server-owned in
`RakGamingUpdater-Server/src/data/reviewCooldownCatalog.ts`; the renderer consumes
the returned group and spell metadata. Review the catalog when the raid ships with a
major class, talent, spell, or consumable update.

- Compare the current retail spell set with Lorrgs. Keep queryable abilities that
  Lorrgs hides, but put them in `REVIEW_COOLDOWN_DEFAULT_DISABLED_SPELL_IDS`.
- Verify every spell ID and English spell-name comment against the current Wago Tools
  `Spell.Name_lang` column (`SpellName` on older builds).
- Confirm the category, primary category, and default-enabled state. One spell may
  belong to multiple categories.
- Determine whether WCL emits `cast`, `applybuff`, `applydebuff`, `removebuff`, or a
  combination. Aura tracking remains ID-based.
- Keep item matching name-based in `REVIEW_COOLDOWN_ITEM_DEFINITIONS` when consumable
  IDs vary, and map the name to one canonical timeline spell ID.
- For each season's raids, dungeon rotation and PvP sets, join trinkets
  (`Item.InventoryType = 12`) through `ItemXItemEffect` to `ItemEffect`. Check
  `TriggerType = 0` against actual casts. If no cast appears, check the spell's
  triggered effects and compare their timestamps across targets. Use verified
  event IDs to preserve targets and exclude same-name equip procs. Group by
  effect under DPS CDs, Personals, Raid CDs or Utility.
- To find examples cheaply, check `report.masterData.abilities { gameID }`
  before fetching events. Check gear in `CombatantInfo` and inspect the actual
  event types. The ability list alone cannot distinguish a use from a proc.
- Check alternate interrupt IDs, pet command/owner attribution, and whether successful
  interrupts use a different event spell ID.
- Add narrowly scoped normalization only for demonstrated behavior such as duplicate
  talented casts or spec-dependent categories.
- Increment `REVIEW_COOLDOWN_CATALOG_VERSION` for every catalog or normalization
  change that can alter fetched results. It is part of the server cache key.

Test at least one player of every class and both tank/healer/DPS roles. Confirm spec
icons, role/class/name sorting, targets, raid markers, pets attributed to owners,
deaths/resurrections, and source/target duplication for external cooldowns.

### 5. Audit boss casts on real pulls

The base fetch and pagination are in `RakGamingUpdater-Server/src/api/wcl/fights.ts`;
normalization is in `src/utility/reviewBossCastEvents.ts`. First inspect the generic
result on the longest pull of every encounter.

Check all supported difficulties because spell IDs and event shapes may differ:

- player and mind-controlled-player casts are excluded;
- Environment casts are hidden by default;
- melee swings and passive/proc events do not pollute the list;
- begin, complete, and interrupt outcomes are represented by evidence from their own
  events rather than inferred completion;
- source NPC, spawn instance, raid marker, target list, and target markers are correct;
- cast bars use trustworthy start/outcome timing;
- repeated casts aggregate using the timeline's shared rules; and
- pull comparison uses boss spells from the longest selected pull.

Only then add entries to
`RakGamingUpdater-Server/src/data/reviewBossCastEnrichments.ts`:

- `REVIEW_BOSS_CAST_TARGET_DEBUFF_DEFINITIONS` associates a cast with target auras.
  Capture IDs from every difficulty and derive association windows from observed
  timestamps. Do not synthesize unmatched applications unless the timeline event is
  useful and the relationship is proven.
- `REVIEW_BOSS_CAST_ABILITY_OVERRIDES` supplies a more useful timeline label or a
  different default-visible state while retaining the real spell ID.
- `REVIEW_BOSS_CAST_SUPPRESSED_ABILITIES` removes proven duplicate selector/proc
  events, not merely unfamiliar spells.
- `REVIEW_BOSS_CAST_START_FALLBACK_DEFINITIONS` retains an unmatched `begincast`
  only for mechanics where WCL demonstrably omits the terminal event. Keep this
  allowlist narrow: the UI labels such evidence as "started" and must not infer a
  successful completion.

Encounter-specific shortcuts attached to boss-cast occurrences live in the updater's
`app/reviewBossCastActions.ts`. Add them to that data-driven registry rather than to
timeline templates. URL builders must use `URLSearchParams` for WCL pins and preserve
the normal left-click seek action. When WCL exposes a stable phase for the mechanic,
prefer its `phase` parameter and omit redundant time bounds. Otherwise use
report-relative fight/occurrence timestamps and clamp the viewport to the pull. Verify
the shortcut in collapsed, full, comparison, and detached views. Prefer
mechanic-specific cast-start/end windows over a broad centered window when the
encounter provides a reliable duration. Scope damage pins to the intended NPC or to an
aura-presence range so overlapping mechanics cannot leak into the result.

Increment `REVIEW_BOSS_CAST_ENRICHMENTS_VERSION` whenever an enrichment can change
the returned data. Add fixtures to `src/utility/reviewBossCastEvents.test.ts`, covering
successful casts, interrupts, duplicate NPCs without reliable instances, target
association boundaries, and difficulty variants.

### 6. Add encounter alerts sparingly

Encounter alerts are exceptional, high-value events such as a mechanic reaching the
boss and healing it. They are not a second boss-spell catalog.

Definitions live in
`RakGamingUpdater-Server/src/data/reviewEncounterAlerts.ts`. Before adding one:

- identify the exact WCL event type, spell ID, hostility side, source, and target;
- verify it on a success and a failure, across applicable difficulties;
- make the label short and the description explain what went wrong;
- verify that the event timestamp is the moment a reviewer needs to see;
- reuse normal aggregation and seeking behavior; and
- ensure its narrow filter does not materially increase pages or quota use.

Increment `REVIEW_ENCOUNTER_ALERTS_VERSION`, update
`src/data/reviewEncounterAlerts.test.ts`, and verify the alert in collapsed, expanded,
comparison, and detached timeline contexts.

If an addition introduces client-owned wording, add the key to every locale under
`app/translations`. Encounter and ability names supplied by WCL should remain data,
not duplicated translation keys. Server-provided alert labels/descriptions are
currently English data; changing that contract requires an explicit localization
design rather than embedding locale branches in the registry.

### 7. Add and verify replay maps

Generic replays work without a bundled background, but every release-supported raid
floor should have local map tiles. Full technical details are in `app/replayMaps.ts`
and `scripts/build_replay_maps.py`.

For a new raid:

1. Gather UI map IDs from fight `maps { id }` and actual position samples. Do not feed
   terrain map IDs into the builder.
2. Update the builder's pinned `SOURCE_BUILD` to a verified current Retail build.
3. Add the raid floors to `DEFAULT_UI_MAP_IDS`.
4. Install or update Pillow if needed. When changing builds, regenerate every
   configured floor and the fallback index together. A partial build requires
   a matching source build, tile size and manifest version.

   ```powershell
   python .\scripts\build_replay_maps.py
   ```

5. Inspect base and maximum-resolution tiles. Run
   `node --test scripts/reviewMaps.test.mjs` for the floor and portrait checks.
6. Commit the generated WebP pyramid and updated manifest together.

Validate pull start and late-fight positions, at least two distant points, facing
orientation, Follow and Whole pull modes, pan/zoom, tile boundaries, multi-floor
selection, detached mode, and GPU memory. A convincing but misaligned background is
worse than the grid fallback; never guess coordinate bounds.

### 8. Add encounter-specific replay behavior only with evidence

The generic replay contract and server maintainer notes live in
`RakGamingUpdater-Server/src/utility/reviewReplayEvents.ts`. Encounter extensions are
registered server-side in `src/data/reviewReplayExtensions.ts` and renderer-side in
`app/renderer/replay/replayExtensions.ts`.

#### Coiled Altar (3429)

Replay version **32** uses a unique coordinate-bearing initial cast (`1285847`)
between successive coordinate-bearing fixation casts to associate earlier NPC
observations with the correct spirit branch. This replaces the two-second
ownership guess only where that evidence exists. Missing or multiple helpers
retain the fallback and record their evidence status. Collapsed fixation casts
do not receive a unique initial association. Only source-owned coordinates qualify.

Observation boundaries are separate from aura ownership and missing-removal
fallbacks. The first visibility interval can begin at its associated observed
cast, including gaps longer than two seconds. True refixates retain their original
timing and carried movement. `sourceIdentityEvidence`, `initialObservationEvidence`
and optional `initialObservationAt` describe reconstruction evidence rather than
an independently measured NPC trajectory. No movement constants were fitted.
Deploy server and client version 32 together to invalidate old replay caches.
Evidence and controls are in
`analysis/coiled-altar/review/experiments/initial-observation-partition/`.

Replay version **31** routes a fixation removal to the active source-and-target
pair across reused WCL spirit identifiers. A later spawn can share a report actor
and instance with an older creature whose aura is still applied. The October 18
raw log confirms distinct creature GUIDs and 11.66 seconds of overlapping aura
ownership. This prevents the older displayed fixation from ending at the newer
spawn boundary. Source GUIDs are research evidence only. The application uses
existing WCL fields and has no local-log dependency.

If several active branches share both source and target, or an NPC death cannot
identify one active branch, the reconstruction conservatively ends the reliable
track and records `sourceIdentityAmbiguous` with its `endEvidence`. These are
observation limits, not proof of individual NPC death. Missing removal events
retain the previous fallback. Physical movement constants remain unchanged.
The server and client must deploy version 31 together. Research and the raw-source
proof are in `analysis/coiled-altar/review/experiments/heroic-contact-visuals/`.

Replay version **30** can close a real player death window without an explicit
resurrection offer when a later source action carries that player's own finite
positive health (`resourceActor: 1`). This records the first confirmed active
observation in the available feed, not the exact resurrection acceptance time.
An action alone, target-owned health, passive healing and aura removal do not
qualify. The required friendly stream now includes the narrow Spirit of Redemption
**27827** application/refresh/removal events. Only its successful completion enables
this inference. Known ghost intervals block acceptance, including actions at the
same timestamp as their application/removal. A missing application paired with
a refresh/removal conservatively covers the earlier interval.

The paired research reproduced all fourteen archived v29 payloads, covering twelve
full pulls and two bounded position datasets. Only Paladin130 in public report
`LXh4FjJVcvkBt8qz`, fight 12, changed life intervals. Raw XY/facing, casts and mechanic
overlays were identical. A real ghost-aura control includes positive-health casts,
so health must retain its owner and form context. Direct processor callers without
verified aura coverage keep implicit return inference disabled. Client and server
must deploy version 30 together. Motion physics and its remaining visual-validation
limits are unchanged.

Replay version **29** excludes WCL death events explicitly marked `feign: true`
from actual-death handling. The same predicate drives player lifecycle, Coiled
fixation/Resonance closure and post-tuning spirit retirement, and Vashnik death
evidence. Feigned events retain their owner-scoped coordinate observations and
remain distinct from real deaths during deduplication. This fixes a Hunter left
dead for minutes in the public video-validation report while still casting.
It does not infer resurrection from arbitrary subsequent actions. The spirit
physics profile remains v3.

Apply this exclusion to the main death timeline as well. In a check of fight IDs
1 through 44 in one report, 37 fights returned player deaths. The general stream
contained 717 player death events. Dropping two Hunter events marked `feign: true`
left the same 715 ordered (fight, target, timestamp) tuples as the dedicated
`Deaths` query. Keep resurrection events in the original stream.

Replay version **28** also separates the observed target pose used for gaze from
the interpolated target position used for chase integration. Pairing a future
interpolated coordinate with the last observed facing can invent a look-away and
create a false spirit path. `sampleCoiledAltarGazePose` is shared by movement and
the overlay, expires position/facing independently, and does not backfill a future
gaze coordinate. Speed, initial delay and gaze-angle presets are unchanged by
this correction. Server rules identify `coiled-spirit-v3` and its gaze-pose policy.
Research and independent video calibration are under
`analysis/coiled-altar/precision-round2/`. The broader validation remains active.

Replay version **27** adds historical spirit rules and replaces six overlapping
position feeds with one player-owned `All` feed, capped independently at 30 pages.
The loader validates the coordinate owner against report player metadata for both
source- and target-owned resources, including self-targeted events. Aura query
arguments were not reliable position selectors. Optional failure preserves the
base replay, marks enrichment incomplete, and prevents caching the degraded result.

On the October 15 kill, version 27 retained 169,527 distinct player positions,
up from 71,328 in version 26. It kept every previously recorded position and
facing. These counts measure sample coverage. The full feed cost 21 pages.
The previous optional feeds cost 18 pages, including one that exceeded its
five-page cap and was discarded. Complete NPC
position captures across five pulls yielded only spawn casts for spirits. Another
broad NPC position feed would not supply continuous motion in those captures.

Rules use report origin + fight offset and report region. The official tuning
dates are October 13 US / October 14 EU. The activation date remains unresolved
without further evidence. On Mythic, a first completed Dreadmarch with at least 12
living roster players can resolve that date from its logged three or four targets.
The 1,500 ms post-cast association window excludes later possession propagation.
The rules overlay records whether the era comes from dates or this inference.
Unknown regions/context remain explicit. Post-tuning target death retires that
physical spirit, while coordinate-bearing new spawns can reuse a WCL instance.
Historical aura-only refixations remain supported.

The legacy 30° half-angle was experimental. The current 35° half-angle assumes
the [10° widening in the hotfix notes](https://worldofwarcraft.blizzard.com/en-gb/news/24307310)
refers to the full cone. If it refers to the half-angle, the result would be 40°.
The absolute angle is unverified. Speed (4 yd/s) and the 2.2 s starting delay
remain experimental. Immediate red glow does not establish
that the movement delay vanished. The serialized profile drives simulation and
gaze/lock labels together. Orb counts/radii are outside this spirit model.
Dreadmarch targets and Eternal Nightfall duration already follow recorded events.

Inferred samples retain their initial WCL anchor timestamp and age rather than
presenting integration steps as fresh observations. Dashed actor diamonds and
tooltips identify inference. The legend separates predicted overlap from logged
Resonance on players. The player's location is not the spirits' meeting point.
The research in `analysis/coiled-altar/research.md` contains five-pull diagnostics,
VOD sampling/camera exclusions and the limited independent spatial evidence.
Those checks do not establish a calibrated trajectory-accuracy percentage.

For regression checks, sample gaze in raw WCL coordinates and project both
the observer pose (including facing) and the spirit into the same map space
for the label. Across 12 full archived v32 pulls in `initial-observation-partition/production-v32`,
the label and simulation agreed at 104,964 samples taken every 100 ms starting
2.2 s after each fixation. This checks projection consistency only.

For movement calibration, count each paired Resonance application once and
exclude damage-only evidence. Of ten paired applications, seven had exactly one
active spirit per affected player. At the application time, four of those seven
pairs were within 3.2 yd at all three integration steps tested (25, 10 and 5 ms).
Only two unambiguous pairs were post-tuning. Keep the 25 ms step until independent
video evidence supports changing it. Do not use these counts as an accuracy rate.

Replay version changes require coordinated client and server deployment. The
Coiled study preserves the Vashnik geometry and its archived research baseline.
The shared version 29 correction also excludes feigned carrier/totem deaths.

#### Vashnik (3455)

The Vashnik extension provides three independently switchable layers: the
experimental Mythic reference line, Plague Froth and its wave fronts, and Malignant Totems.
The reference is five positions, 10 yd apart, starting at WCL (290, 432.5), at
38 degrees below the positive WCL x axis. Positions are projected through the
active floor transform, including UiMap 2608's Y reflection. Numbers identify
reference positions; they do not claim to recover historical world-marker icons.

Server `reviewReplayExtensions/vashnik.ts` collects aura 1281913, summon 1306820,
and totem NPC 269430 lifetimes. The nominal Froth timer is six seconds. The timer
uses the expected expiry rather than counting down to a future player death or
the end of a truncated pull. A duration-compatible removal or early removal
within 250 ms of the same carrier's death freezes the release origin. V4/replay
25 pairs death/removal in either order and deduplicates per aura. Death alone,
unrelated early removal, and late cleanup after a previous death do not create
a release. Origin selection stays on the Vashnik floor; stale/missing positions
remain explicit and cannot create geometry at a guessed player location.
Release metadata includes aura lifetime, removal/death association and origin
provenance. Application inputs remain WCL-only; local-log scanning/importing was
research-only and is not an application dependency.

One optional `All` stream collects player-owned coordinates from casts, damage,
healing, resource changes and drains. A separate disjoint `All` stream requests
coordinates owned by totem NPC 269430. Both query source/target ownership explicitly;
`resourceActor` remains authoritative locally. A player hit by a totem does not
supply the totem's coordinate. Totem observations are resolved directly from either
endpoint and instance, even before the NPC's first cast.

Every replay stream supplies explicit fight start/end bounds on every page. On
the measured endpoint, omitting endTime returned an empty second page after about
10,000 events and silently missed later observations. Follow advancing cursors to
terminal null, including empty advancing pages; repeated/backward cursors are
incomplete results. Player enrichment has an independent 30-page cap, measured
against full fights needing 10–11 pages; other optional streams retain five pages.
Any optional failure marks enrichment incomplete, keeps the base replay, skips
caching, and permits retry. Do not reintroduce the six overlapping aura queries:
the exact target-Healing probe returned identical data with real, absent and
impossible aura arguments. Aura arguments were not a validated time scope.

Totem reconstruction combines summon/death times, four fixed-axis wave rays,
observed NPC coordinates where available, and a compact aggregate spawn prior
from the public-report research. The parent lives in `vashnikSpawnPrior.ts` and
the summon-order fields in `vashnikOrderPrior.ts`; both contain aggregate weights,
not reports, player identities, or credentials. The assumptions
are a 1 yd candidate lattice, 3 yd effective wave half-width, 3 yd initial gap,
5 yd starting offset, 12 yd/s travel, and a 15 s wave display window. These are
approximate geometry, not collision data. One deterministic plausible location is
selected; the display must never imply that location or its attributed wave was
uniquely recovered from WCL. Overlay metadata separates observed, timing-constrained,
survival-constrained, and prior-only positions, includes real coordinate timestamps, and records the
wave model version. Wave origins identify the nearby observation time and its
signed offset from release; they are approximate release positions. A modeled wave
assignment is explicitly inferred even when a totem's coordinate/death is logged.

Replay version 24 separates likelihood weights from deterministic display sampling.
`vashnikProbability.ts` normalizes log weights and samples one categorical
quantile per NPC. Do not restore per-cell hashed Gumbel ranks: correlated ranks
severely biased even a three-candidate distribution (an intended 50% candidate
was selected 93% of the time). Do not impose the former 2 yd inferred-totem
exclusion rule: two simultaneously surviving logged NPCs are sqrt(2) yd apart in
WCL coordinates. Overlay metadata includes effective candidate count and the
selected candidate's model probability; these are model summaries, not
independently calibrated confidence levels. Sampling remains illustrative.
The parent prior and collision parameters are unchanged. Smoothing improved a
selective video density diagnostic but worsened held-out clear-count forecasts
and the additional October 7 frame, so it was not promoted. Research and the
spatial-accuracy benchmark: `analysis/vashnik/prediction-improvement/`.

`vashnikSpawnOrder.ts` derives three equal rank groups from complete twelve-summon
source bursts, using fractional membership for timestamp ties. Missing/partial
bursts and unknown fountain sources fall back to the parent. Conditional priors
were fitted on public reports only with report-level holdouts; regenerate the
aggregate source with `analysis/vashnik/prediction-improvement/scripts/export_order_prior.py`.

After a completed Malignance cast, the exact later death-to-wave model failed
withheld NPC coordinates. `vashnikSurvival.ts` instead conditions through the
first completion, with independent Gaussian origin-error sensitivity (0.5 yd plus
7 yd/s times observation age in quadrature). These errors are assumptions, not
calibrated confidence bounds. Keep the logged removal time unchanged and leave
late wave attribution unresolved; do not invent an automatic-expiry or movement
cause. Damage/DoT ticks do not prove a new cast, and source instances/lifetimes
remain authoritative. This uses the existing required enemy-cast feed, adding no
WCL position queries. Overlays record evidence cutoff, completed-cast timestamp,
rank weights and whether exact death timing was used. Logged NPC coordinates
still take priority over inference.

Dashed diamonds are inferred positions, solid diamonds have a logged coordinate,
and faded `?` diamonds have only a spatial-prior fallback. Orange/purple distinguish
fire/shadow sources. Totems disappear on logged death, not on a simulated overlap;
without a death event they remain through their known lifetime/fight end. Seeking
backward restores them without rerolling the inferred location. Custom totem glyphs
replace generic duplicate NPC glyphs in the renderer. Their positions and the
reference line participate in Whole pull framing.

Encounter legend components supply compact entries inside the existing
`stage-legend`, alongside Player, Boss and Add. Vashnik and Coiled Altar use its
shared spacing, small symbols and wrapping; they do not render separate panels.
Short labels distinguish logged observations from inferred positions/overlaps.
Native hover titles explain reference spacing, Froth timing, wave directions,
source colors, totem lifetime and inference, or spirit movement assumptions and
logged Resonance. The reference-line entry appears only when that replay
contains the five-point reference.

Replay version 26 invalidates old replay caches. Server and app must be released
together. Electron checks the replay version before accepting a response.
Reload replay forces a new request.

The October 19 review preserves NPC coordinates logged at the exact death
timestamp even when a base-stream death precedes the position event. A newly
summoned lifetime takes priority at an instance-reuse boundary; observations
strictly after death are excluded. `deathTimingUsed` is true only for a position
actually inferred using compatible death timing, not a logged coordinate or a
prior-only fallback. The on-map text and payload label both call the 38-degree
line experimental. The probability model remains v4; this is a lifecycle and
provenance correction, without retuning its geometry or priors. Review evidence:
`analysis/vashnik/review-session/README.md` in the workspace analysis directory.

The replay service's completed and in-flight caches are scoped to the requesting
socket and an opaque WCL-authorization fingerprint. Another socket or a changed
authorization cannot reuse its private replay payload. This adds no WCL query;
rotation can invalidate reuse. This scope applies to replay caches specifically,
not the separate report metadata/actor/fight caches.

Live reports can gain bosses and adds while the cached actor list is still fresh.
The replay loader merges new players from the fight roster. For an unknown positive
source ID outside that roster, it refreshes actor metadata once and reuses the
downloaded events. A forced replay reload bypasses the actor cache from the start.
If the extra lookup fails or the source is still unknown, keep the partial replay
available with `enrichmentComplete: false` and retry on reload.

Focused checks: server `vashnik.test.ts`, replay loader/processor tests, client
`node --test scripts/replay.test.mjs scripts/vashnikReplay.test.mjs`, both type checks,
and builds. Corrected full-pull checks on a 341 s private kill and a 462 s public
wipe used 14 and 15 WCL pages respectively, retaining 75,320 and 85,694 player
position records (including distinct same-timestamp points). All 95 observed normal
releases obtained anchors; the oldest anchors were 239 and 123 ms. Processing took
approximately 0.43–0.61 s locally; serialized replay sizes were 8.42 and 9.62 MB
(gzip equivalents 0.90 and 1.03 MB). These supersede the earlier unbounded-query
13/14-page measurements and are payload sizes, not production transfer timings.
Browser checks cover all layer controls, map alignment, debuff timers, wave motion,
logged-death removal, rewind, solid/inferred/approximate glyphs, and forced reload.

The precision comparison used the exact v21 research window before editing v22:
v22 already retained all 12,986 available player samples, with 0.585 yd p95 error
against withheld WCL observations. Consolidation preserves those samples using
four player/mechanic pages plus one new NPC-only page, versus nine old requests.
This is not independently measured game accuracy.
Auditing all 1,490 placement-study origins changed 19 points (one by 2.89 yd), and
the broader NPC audit found no extra totem coordinates beyond the original 29.
Refitting all three placement models changed the line's predicted gain by less
than 0.013 totems. That audit preceded the probability-model changes. The version
24 multi-metric reassessment retains a modest modeled mean advantage for the
38-degree, 10-yard reference, with mixed cleanup and tail results; it remains
experimental rather than a demonstrated overall optimum.
Workspace reproduction and limitations: `analysis/vashnik/reports/precision-review.md`;
audited priors: `precision-refit/round2-models`; raw reports stay outside Git.

When a mechanic genuinely benefits from replay visualization:

- prove which WCL events define spawn, assignment, movement, success, failure, death,
  despawn, and refixation behavior;
- save small anonymized fixtures containing boundary and failure cases;
- request the narrowest event streams possible;
- mark nonessential precision/enrichment streams `required: false` so base replay can
  still load;
- keep processing deterministic and separate from Vue rendering;
- use typed overlays and a dedicated renderer component;
- ensure unknown overlays are safe for older/detached clients to ignore;
- test actor instances and lifecycle changes instead of assuming one NPC per report
  ID; and
- measure WCL page count, payload size, server processing time, client transfer time,
  and render responsiveness on the longest pull.

Do not fetch unfiltered damage/healing as a default precision strategy. Consolidate
position feeds using verified resource ownership, preserve required mechanic and
lifecycle events, and measure full-fight pages before changing budgets. Vashnik's
measured optional player feed is capped at 30 pages; other optional streams default
to five, and base replay has a separate shared budget.

If the serialized replay contract changes, update matching server/client types and
increment `REVIEW_REPLAY_VERSION` in both
`RakGamingUpdater-Server/src/utility/reviewReplayEvents.ts` and `app/replay.ts` in the
same release. A map-only asset update does not require a protocol bump.

### 9. Review caching, compatibility, and deployment

See the [shared fight data diagram](app-flows.html#fight-data) for request and
retry behavior. Both windows use the same Electron transport. Keep fight freshness
in `app/main/wclFightCache.ts` and the response checks and cache keys in
`app/main/wclRequestTransport.ts`. The 30-minute lifetime starts on completion.
Electron retains at most eight complete replays. The server's separate caches
limit WCL quota usage. Report lists and details still refresh independently in
the main window on a 15-second lifetime.

The renderer keeps visible rows, loading state and errors. A detached window
receives report metadata and playback context, then reads its tracks from
Electron. Keep cursor and playback updates separate from fight data. The compact
strip counts the selected raid’s casts once each, even when comparison lists a
single player’s spells. It follows group and spell edits in the detached window.

On entering comparison, check the selected pull again. Resolve the player and
visible range before loading up to three additional pulls at a time. A player
chosen from an earlier pull can stay selected across a remount of the same
pull. When switching pulls, check the new roster. Release unused rows when
changing players or closing comparison. Keep the selected pull for the strip.

Each response updates its own comparison row. Build the spell picker from
the player’s unfiltered events so hidden spells remain available. After
**Show all**, store only the spells the user hides. The spells already loaded
may cover just one player or a few pulls. Honor existing custom lists as
explicit selections until the user resets them.

Keep the selected replay while its tab is hidden. Send its last complete
`knownResultID` with the next read. Only Electron can confirm it is unchanged.
This avoids copying a large replay and rebuilding predictions. Never reuse IDs
after invalidation. Release the local replay when the report or pull changes.

Both Electron and the server drop a replay’s cache entry **before** reloading.
Other readers join the pending request. Show available data with Retry on a
partial response or failure. The next read must fetch fresh data. Run
`node --test scripts/reviewFightData.test.mjs` and the server’s
`src/api/wcl/replay.test.ts` when changing this behavior.

Before deployment, check these items.

- increment the relevant data version constant when changing server-derived results;
- verify that cache keys include the version and encounter identity where required;
- never cache a failed or incomplete supplemental request as a valid empty result;
- ensure partial boss-cast/replay enrichment can retry without discarding good base
  data;
- coordinate server and app deployment when a transport/type contract changes; and
- restart the development server after server code changes before treating a stale
  result as an application bug.

New local artwork and map assets are Vite content-hashed and need no data-version
bump. During a rolling deployment, replay protocol mismatches are deliberately
rejected; deploy coordinated server/client versions and verify the unavailable-state
UX rather than silently accepting incompatible data.

### 10. Run the release acceptance matrix

Run these checks in the updater repository.

```powershell
npx.cmd vue-tsc --noEmit
node --test scripts/*.test.mjs
npx.cmd vite build
git diff --check
```

Run the WCL server checks from `../Rak Gaming Announcer`.

```powershell
npm.cmd run typecheck:server
npx.cmd vitest run RakGamingUpdater-Server/src/
```

The updater suite checks the shipped OBS encoder through a full 16-bit cycle.
If you change marker sampling, also test a half-pixel vertical offset at 360p
and 480p. Each 360p symbol covers only 2.67 rows. Count fractional coverage
when averaging brightness, keep CRC validation enabled, and check a recorded
stream against the combat timer. An encoder round trip alone cannot verify
clock alignment.

Manually verify at minimum:

- one kill, one early wipe, and one longest pull for every encounter;
- every supported difficulty represented in available logs;
- report/fight selection, progress colors, phase labels, and custom URLs;
- collapsed and expanded Raid views;
- every cooldown filter and spell filter persistence while switching bosses;
- deaths, pending resurrections, accepted resurrections, targets, marks, and pets;
- boss casts in collapsed/full modes, target details, interrupts, aggregation, and
  Wowhead links/tooltips;
- pull comparison sorting, infinite loading, phase alignment, longest-pull boss casts,
  and cross-pull seek;
- replay actors, facing, casts, background, zoom, controls, paused seeking, and any
  encounter extension;
- attached, detached, minimized, reattached, and application-quit behavior;
- open a valid review link with the app closed, first with a saved session and
  then with manual sign-in within 15 seconds. Verify the linked recording starts
  at the requested time. Repeat during a main-window reload. A newer link wins,
  and a lost recording-list reply must show an error within 10 seconds of the
  request. Reconnecting must leave the current selection alone when still valid.
- YouTube selection, stream/report matching, manual offset, automatic sync marker,
  queued seeks, frame stepping, hotkeys, fullscreen, and open-at-time links; and
- light/dark theme, narrow window, scrollbars, dropdown stacking, loading/error/empty
  states, and retry behavior.

Watch development and production-like server logs for WCL GraphQL errors, page-budget
exhaustion, incomplete supplemental streams, actor attribution warnings, unexpected
empty results, slow requests, and repeated refetching. Record known gaps explicitly;
do not hide uncertain data behind a polished but unsupported visualization.

### 11. Commit and deploy cleanly

Keep reviewable concerns separate when possible:

1. generic/schema changes and tests;
2. cooldown catalog updates;
3. boss-cast enrichments and alerts;
4. replay maps/assets;
5. encounter-specific replay extensions; and
6. UI artwork/polish.

When the work began as one large experimental change, first review both repositories,
separate generated assets from logic, remove diagnostics and temporary exports, run
the full matrix, and only then split commits along those boundaries. After deploying,
smoke-test a previously cached report and a newly uploaded report.

## Encounter artwork in the fight selector

The fight selector groups pulls by encounter and difficulty. Its group header can
show a World of Warcraft Encounter Journal portrait. The implementation has three
parts:

- `app/assets/review-encounters/<encounterID>.webp` contains the bundled image.
- `app/reviewEncounterArt.ts` maps the WCL encounter ID to the imported asset.
- `app/renderer/components/ReviewWclSelectors.vue` attaches the resolved image to
  the dropdown section. `Dropdown.vue` owns only the generic section-image layout.

An encounter absent from the manifest intentionally receives the normal text-only
section header. Do not add a guessed mapping or match artwork by encounter name.

### 1. Find the encounter ID

Use the `encounterID` returned with WCL fight data. For development, the repository's
WCL query bridge can query a known report:

```graphql
query ReviewEncounterIDs($reportCode: String!) {
  reportData {
    report(code: $reportCode) {
      zone {
        encounters {
          id
          name
        }
      }
      fights {
        id
        encounterID
        name
      }
    }
  }
}
```

Confirm the ID against at least one real fight. Do not use the fight ID, NPC ID,
zone ID, map ID, or Encounter Journal ID in its place; they identify different
things.

### 2. Find the Encounter Journal artwork

Open the corresponding Wowhead encounter guide and find the encounter overview's
`Image` link. It normally resolves to a URL shaped like:

```text
https://wow.zamimg.com/images/wow/journal/ui-ej-boss-<name>.png
```

Download the original image once. Do not put that remote URL into application code.
Prefer the Encounter Journal image over a guide banner or screenshot because the
Journal assets have a consistent transparent 2:1 composition.

If no appropriate Journal image exists, leave the encounter unmapped until a stable
asset is available. For multi-boss encounters, prefer the official combined Journal
image rather than arbitrarily selecting one boss.

### 3. Prepare the asset

The current source images are 128 x 64 pixels. Preserve that 2:1 aspect ratio and
transparent background. Store the result as lossless WebP named with the decimal WCL
encounter ID:

```powershell
ffmpeg -i .\source.png -c:v libwebp -lossless 1 -compression_level 6 `
  .\app\assets\review-encounters\3429.webp
```

Do not upscale these assets: the selector renders them at 64 x 32 pixels. If a future
source is larger, resizing to 128 x 64 is sufficient. Check the converted file before
committing it and make sure transparency was preserved.

### 4. Register and document it

Import the WebP in `app/reviewEncounterArt.ts`, then add one entry to
`REVIEW_ENCOUNTER_ART` using the WCL encounter ID as the key. Keep the entries sorted
numerically.

Add the encounter, ID, and original source URL to the source table below. The source
URL is provenance only and is never requested by the application.

### 5. Validate the result

Run the relevant automated checks:

```powershell
npx.cmd vue-tsc --noEmit
node scripts/reviewFights.test.mjs
npx.cmd vite build
git diff --check
```

Then inspect the fight dropdown with real data and verify:

- the image belongs to the encounter represented by that section;
- the image appears once in the section header, not on every pull card;
- the header remains readable in both light and dark themes;
- scrolling between encounter groups does not overlap or clip the sticky header;
- pull cards retain their two-column layout and progress information;
- an encounter without a manifest entry still has a clean text-only header; and
- the production build contains a hashed copy of the new WebP asset.

## Current encounter-art sources

| Encounter ID | Encounter | Original source |
| ---: | --- | --- |
| 3379 | Nymrissa Wavecaller | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-nagasorcerer.png` |
| 3420 | Sszorak | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-brute.png` |
| 3421 | The Twin Fangs | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-twins.png` |
| 3429 | The Coiled Altar | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-zuljanmalacrass.png` |
| 3445 | Entombed Sentinels | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-golems.png` |
| 3455 | Vashnik the Malignant | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-alchemist.png` |
| 3470 | Nek'zali the Soulcoiler | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-priestess.png` |
| 3492 | Ula'tek | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-ulatek.png` |
| 3497 | The Lost Explorers | `https://wow.zamimg.com/images/wow/journal/ui-ej-boss-tortollans.png` |
| 3513 | Kith'ix | [Retail 12.1.5.70391 CASC FileDataID 8214195](https://wago.tools/api/casc/8214195?version=12.1.5.70391), resolved from `JournalEncounterCreature` row 6213 / Journal encounter 2896; converted from BLP to lossless WebP with Pillow, preserving 128 x 64 RGBA. |
| 3540 | Azhemoth | [Eclipse PTR 12.2.0.71601 CASC FileDataID 8471843](https://wago.tools/api/casc/8471843?version=12.2.0.71601), `JournalEncounterCreature` 6247 / Journal encounter 2902. |
| 3541 | Keth'rezar, Oblivion's Grasp | [Eclipse PTR 12.2.0.71601 CASC FileDataID 8471848](https://wago.tools/api/casc/8471848?version=12.2.0.71601), `JournalEncounterCreature` 6282 / Journal encounter 2903. |
| 3542 | Forgewatcher Eccutus | [Eclipse PTR 12.2.0.71601 CASC FileDataID 8471846](https://wago.tools/api/casc/8471846?version=12.2.0.71601), `JournalEncounterCreature` 6271 / Journal encounter 2904. |
| 3543 | Vixilath | [Eclipse PTR 12.2.0.71601 CASC FileDataID 8471853](https://wago.tools/api/casc/8471853?version=12.2.0.71601), `JournalEncounterCreature` 6256 / Journal encounter 2905. |
| 3544 | The Oracle | [Eclipse PTR 12.2.0.71601 CASC FileDataID 8471850](https://wago.tools/api/casc/8471850?version=12.2.0.71601), `JournalEncounterCreature` 6250 / Journal encounter 2906. |
| 3545 | Gemellus Prime | [Eclipse PTR 12.2.0.71601 CASC FileDataID 8471847](https://wago.tools/api/casc/8471847?version=12.2.0.71601), `JournalEncounterCreature` 6258 / Journal encounter 2907. |
| 3546 | Echo of Archaedas | [Eclipse PTR 12.2.0.71601 CASC FileDataID 8471845](https://wago.tools/api/casc/8471845?version=12.2.0.71601), `JournalEncounterCreature` 6275 / Journal encounter 2908. |
| 3547 | Xal'atath | [Eclipse PTR 12.2.0.71601 CASC FileDataID 6636193](https://wago.tools/api/casc/6636193?version=12.2.0.71601), `JournalEncounterCreature` 6242 / Journal encounter 2909. |
| 3549 | Noctinaxx | [Eclipse PTR 12.2.0.71601 CASC FileDataID 8471851](https://wago.tools/api/casc/8471851?version=12.2.0.71601), `JournalEncounterCreature` 6220 / Journal encounter 2910. |

## Adding other curated Reviews data

Use the same pattern for future manual additions such as encounter aliases, special
timeline alerts, or replay presentation metadata:

1. Identify the stable WCL key and document what it represents.
2. Put domain-specific data in a dedicated module instead of expanding a generic UI
   component.
3. Expose a small lookup or transformation function to consumers.
4. Define the behavior for missing data before adding the first entry.
5. Record external sources and any conversion steps here or in a linked specialist
   document.
6. Add a focused automated test for logic; use a visual checklist for presentation.

If the curated list becomes large enough to be error-prone, add a build-time
validation script that checks duplicate IDs, missing assets, source-table coverage,
and image dimensions. Do not move these checks into renderer startup.

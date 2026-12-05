# DrumConform

**Multi-Track Drum Quantizer for LUNA** · **R-McG** · **0.6.0**

Tighten live drums in LUNA. Move every mic together to preserve phase relationships, then dial in the feel with Strength. Follow the grid, MIDI or an extracted groove, compare playlists, and smooth or repair rough edits without leaving your session.

![DrumConform editing preview](screenshot.png)

## Install

Requires **LUNA 3.1.2 or later**.

1. [Download DrumConform 0.6.0](https://github.com/rmcgaughey-prog/DrumConform-LUNA/releases/latest/download/DrumConform-0.6.0.lunaaddon).
2. Open the `.lunaaddon` file in LUNA and complete the installation prompt.
3. Open a session and choose DrumConform from the Add Ons windows menu.

## Your first pass

Follow the five steps in the window:

1. **Select drums:** select a short phrase across every drum mic, including overheads and rooms, then Capture selection.
2. **Find hits:** start with Kick In and Snare Top as guides. Detect hits, inspect the markers and adjust Sensitivity if needed.
3. **Choose timing:** follow the session grid, MIDI or a groove. Set Strength below 100% to retain some of the original timing.
4. **Write section:** create the edited playlists. Original stays available for comparison.
5. **Listen and repair:** audition the full kit. Mark click locates a nearby join; preview and apply a cut or fade repair on the same playlists.

Use **Compare strengths** to audition timing alternatives and **Start new section** for the next verse or chorus. Verified untouched sections can share matching Strength playlists. LUNA saves automatically.

[User guide (PDF)](DrumConform-User-Guide.pdf) · Hover **Tips** explains each control.

## Source audio

- Continuous, unwarped drum clips across the selected range, without overlaps, existing fades or clip effects.
- Matching source and LUNA hardware sample rates, with audio before and after the selection for edit handles.

## Third-party notices

The included LUNA Builder SDK and UI kit retain their [license](vendor/LICENSE), [SDK notice](vendor/NOTICE) and [UI kit notice](vendor/ui-kit-NOTICE).

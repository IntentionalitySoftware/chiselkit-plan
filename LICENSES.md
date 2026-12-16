# Stage-0 provenance and license inventory

Nothing forked, vendored, installed or redistributed from another project.
The Python reference, checker, written spec and fixtures are original work;
this inventory grants no new license to this repository. No runtime package,
schema file, customer file, copied sample, production core or parser selected.

| Item | Role and terms | Decision |
| --- | --- | --- |
| [CPython 3.13.11](https://docs.python.org/3.13/license.html) | Local interpreter and bundled standard library, PSF license and included component notices | Test-only; no interpreter shipped or code copied. |
| [IANA TZDB](https://www.iana.org/time-zones) 2026f | System TZif files for America/Chicago and UTC, hashed in `lock.json` | Read locally. No redistribution of Apple binaries or assumption that an OS package shares one uniform license. |
| Git | Local versioning and source archive utility, GPL-2.0 | Tool only, no linked or copied source. |
| Microsoft Learn Project XML field documentation, RFC 5545/4180 | Format references linked in `PROFILES.md` | No schema, samples or text bundled. Check schema and example rights separately before use. |
| `@chiselkit/brain` | Future shared control plane | Architectural boundary only. No dependency or grant assumed at this stage. |

## Excluded alternatives

The gameplan's preliminary screen is not an audit of pinned revisions.
[ProjectCraft](https://github.com/UCSLabs/projectcraft),
[utf8proj](https://github.com/alanbld/utf8proj) and
[Cadence](https://github.com/Perchemop/cadence) advertise MIT or Apache-2.0;
[cpm-planner-core](https://crates.io/crates/cpm-planner-core) Apache-2.0 and
[cpm-rs](https://crates.io/crates/cpm-rs) MIT. None is used as a solver,
dependency or oracle. Exclude [GanttProject](https://www.ganttproject.biz/free-gantt-chart-software)
(GPL) and [ProjectLibre Desktop](https://sourceforge.net/projects/projectlibre/)
(CPAL); neither qualifies for a fork.

Only standard MIT and/or Apache-2.0 is acceptable for a forkable in-process
core; no GPL, AGPL, custom riders, uncertain grants or exceptions by analogy.
Before reuse, record exact source URL/revision, files, license text, notices,
changes, dependency tree and per-file/transitive obligations. Review tools,
fixtures and schema redistribution separately. No upstream is approved here.

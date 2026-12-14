# India governance evidence: DPDP and health AI

**Snapshot:** 13 December 2026. This is an engineering evidence map, not legal
advice, an ethics determination, clinical validation, or permission to use
patient data. Sources below are primary government/ICMR publications. Verify
amendments and Gazette notifications before a real deployment or study.

## DPDP Act and Rules status

| Primary source | What it establishes | Status at snapshot |
|---|---|---|
| [Digital Personal Data Protection Act, 2023, Act 22 of 2023 (India Code)](https://www.indiacode.nic.in/bitstream/123456789/20062/1/a2023-22.pdf), especially ss. 1(2), 2, 3, 4–17, 18–26, 33–44 and Schedule | Scope, roles, lawful processing, fiduciary duties, children's data, rights, Board, penalties, amendments and Schedule | Commencement is appointed by Central Government notification, not simply enactment/publication. |
| Central Government commencement notification under Act s. 1(2) ([e-Gazette search](https://egazette.gov.in/) — no direct PDF verified) | Reported phased commencement: ss. 1(2), 2, 18–26, 35–43 and 44(1),(3) from publication; s. 6(9) and s. 27(1)(d) after one year; remaining provisions after eighteen months | Schedule, exact notification number, publication date and calendar commencement dates were not verified against an authenticated notification PDF in this review. Do not claim a tranche is currently in force based on this note alone; obtain and check the Gazette PDF. |
| [Digital Personal Data Protection Rules, 2025, MeitY framework page](https://www.meity.gov.in/data-protection-framework) and [e-Gazette search](https://egazette.gov.in/) (no direct Gazette PDF verified) | Detailed notice/consent, security, breach, child, rights and Significant Data Fiduciary requirements | Reported Rule 1(2) schedule: Rules 1, 2 and 17–21 from publication; Rule 4 after one year; Rules 3, 5–16 and 22–23 after eighteen months. Notification number, publication date, precise text and calendar dates were not verified against the authenticated Gazette PDF; the schedule is provisional pending verification. |

The reported schedules above are not independently verified here against the
original notifications. I could not locate a stable direct authenticated
Gazette PDF, so this note intentionally does not calculate calendar effective
dates or assert which tranche is operative on the snapshot date. The Gazette is
authoritative; the MeitY framework page is an official entry point, not a
substitute for the notification text.

### Corrected interpretation of the existing compliance map

- Do not characterize every Act duty as currently operative or as wholly
  future law without first verifying the commencement notification and its
  publication date. The reported schedule is phased.
- Act section 6(9) requires consent-manager registration to be prescribed;
  its delayed commencement date must be verified from the notification. It
  does not mean every deployment must use a consent manager. Rule 4 concerns
  registration requirements; verify its effective date and applicability.
- The detailed notice, consent, reasonable security safeguards, breach
  intimation, data-principal request, child safeguards, and SDF requirements
  are reported to have Rules in the 18-month tranche. Build readiness, but
  verify the Rules' effective dates before describing them as binding or not
  yet binding on a particular date.
- Rule 7 sets breach-intimation duties: initial intimation to the Board and
  affected Data Principals without delay, followed by fuller information to
  the Board within 72 hours or an extended period allowed by the Board. This
  Rule is reported in the 18-month tranche; verify against the official
  notification. The Act itself says notify the
  Board and affected principals in the prescribed manner; do not describe the
  deadline as a statutory 72-hour GDPR-equivalent currently in force.
- Do not say all cross-border transfer is unrestricted: Act s. 16 allows
  Government restrictions and other Indian laws may impose additional limits.
  Actual cloud/LLM locations, contracts and sectoral rules need operator review.
- SDF obligations should not be described solely as awaiting future
  thresholds. Rule 13 reportedly specifies classes/categories, alongside Government
  designation powers in s. 10. An operator must check the notified criteria;
  classification and the delayed operational duties need counsel review.
- The law uses the defined term **child** (under 18) and requires verifiable
  parental consent subject to statutory exceptions. A general intake boolean
  is not evidence of a verified parent/guardian or age-appropriate notice.
  Rules 10–12 (including exemptions) are reported in the later tranche.
- Do not assume the Act creates an unconditional right to erase every
  clinical record. Section 12(3) ties erasure to withdrawal/cessation and
  retention required by law; other legal retention duties can govern.
  Existing anonymization behavior needs a documented legal/clinical policy
  and must not be represented as fulfilling every erasure request.

## ICMR ethical guidance and the requested governance points

The directly relevant national guidance is ICMR, [Ethical Guidelines for
Application of Artificial Intelligence in Biomedical Research and
Healthcare (2023)](https://www.icmr.gov.in/icmrobject/custom_data/pdf/Ethical-guidelines/Ethical_Guidelines_AI_Healthcare_2023.pdf).
It is guidance, not a substitute for an Institutional Ethics Committee (IEC)
decision, statutory approval, or site authorization. The document covers
healthcare and biomedical research and emphasizes human responsibility,
patient rights/consent, safety, validation, transparency, and accountability.

For the project’s referenced **#4, #5 and #15** governance items, apply these
evidence-backed implications (the numbering here is the project’s review
item numbering, not a claim that ICMR labels its principles with those exact
numbers):

| Project item | ICMR evidence and implication | Approval still outstanding |
|---|---|---|
| **#4 — clinical safety and human oversight** | ICMR calls for human responsibility and accountability across the AI lifecycle and rigorous clinical/field validation before use (guideline sections on accountability and validation; PDF pp. 31–36, 39–42). VitalNet’s emergency escalation and missing-context safeguards are design controls, not evidence of safe performance. Maintain a qualified clinician’s decision authority and a reviewer-unavailable path. | Named clinical owner/site PI; intended-use and escalation approval; locally appropriate validation protocol, acceptance criteria, incident/rollback plan, and explicit go/no-go. |
| **#5 — consent, privacy and data governance** | ICMR discusses participant/patient informed consent, privacy/confidentiality, data sharing and consent for secondary use (PDF pp. 17–23, 26–29; see also research consent sections). A patient is not necessarily the authenticated app user. A schema flag alone does not establish that the patient understood the purpose, language, sharing, or research reuse. | Site and data custodian approval; IEC decision on consent/waiver for each research/evaluation activity; reviewed local-language materials and a defensible secondary-use/retention plan. Do not use identifiable patient records in evaluation without approved authority. |
| **#15 — ethics review / accountable deployment** | ICMR identifies Ethics Committees as stakeholders in the AI lifecycle, and its research guidance expects ethics review for biomedical research involving human participants/data as applicable (AI guideline PDF pp. 40–43; [National Ethical Guidelines for Biomedical and Health Research Involving Human Participants, 2017](https://ethics.ncdirindia.org/asset/pdf/ICMR_National_Ethical_Guidelines.pdf), sections on IEC review and consent). A public-data benchmark or product code does not itself supply IEC approval. | Registered institutional IEC determination for the exact protocol (approval, exemption, waiver or other documented route as applicable); site permission and data-use authority; investigator and continuing safety oversight. |

Page references are PDF page numbers, not printed chapter numbering; check the
linked official PDF where pagination differs by viewer. These points align
with VitalNet's existing hard gate in `docs/evaluation/SHADOW_EVALUATION_PROTOCOL.md`:
no shadow evaluation without an ethics route, clinical owner, data custodian,
and accountable review process. ICMR’s 2017 [National Ethical
Guidelines for Biomedical and Health Research Involving Human Participants](https://ethics.ncdirindia.org/asset/pdf/ICMR_National_Ethical_Guidelines.pdf)
remain the core research ethics reference; confirm the current ICMR/NECRBHR
registry status and applicable institutional rules for the intended site.

## Approvals and operator decisions still open

Before any real-patient processing, visible pilot, or human-participant
evaluation, record the following with the deploying institution. Nothing in
this document grants these approvals:

1. Identify the Data Fiduciary, processors/sub-processors, processing
   purposes, locations, retention schedule, legal bases and applicable
   commencement obligations; obtain privacy/legal review of the notice,
   consent, rights, breach and child workflows.
2. Identify the site PI, qualified clinical owner, data custodian and
   responsible reviewer; have them approve intended use, escalation capacity,
   acceptance thresholds, incident handling and rollback.
3. Obtain a written IEC determination for the specific protocol and data
   access, plus site permission, data-use authorization, and any consent,
   waiver, or exemption determination.
4. Establish child/guardian verification and accessible patient-facing
   explanations in reviewed languages; the current boolean is insufficient
   evidence of these operational steps.
5. Determine the operator's SDF status and evaluate sectoral, state, medical
   record, telemedicine, clinical establishment and procurement requirements
   independently of the DPDP mapping.

## Source verification note

The ICMR AI ethics guidance was checked against the official 2023 PDF. The
DPDP Act/Rules notification text and calendar status were not verified against
authenticated direct Gazette PDFs in this review. Verify exact notification
numbers, dates, sections/rules and commencement clauses against the PDFs and
retain them in the deployment's legal record. This review used no patient records and establishes no institutional or regulatory approval.

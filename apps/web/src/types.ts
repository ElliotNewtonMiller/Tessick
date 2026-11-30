// Shared data shapes for the web app (what the API returns, as the app uses it).
import type { TestCaseGridItem } from "./components/TestCaseQueueGrid";
import type { SpecCaseGridItem } from "./components/SpecCaseListGrid";

export interface Step {
  id: string;
  step_number: number;
  action: string;
  expected_result: string;
}

export interface TestCase extends TestCaseGridItem {
  execution_type: string;
  version_number: number;
  summary: string;
  preconditions: string;
  steps: Step[];
  latest_test_result_id: string | null;
  latest_notes?: string | null;
  test_suite_id?: string;
}

export interface WorkspaceData {
  project: { id: string; name: string; prefix: string };
  suites: Array<{ id: string; name: string; path: string }>;
  plan: { id: string; name: string; status: string };
  run: { id: string; name: string; status: string };
  cases: TestCase[];
}

/** Why Execute mode has (or hasn't) cases to show. */
export type ExecWorkspaceStatus = "NO_PLAN" | "LOADING" | "READY" | "ERROR";

// --- Specification mode: types for GET /api/v1/projects/:id/spec-tree and
// GET /api/v1/cases/:id/versions/latest. Curation-only -- read-only case/step detail,
// plus per-case/suite plan-inclusion toggles. See docs/rfc_01_domain_model.md §2.3.
export interface SpecSuiteNode {
  id: string;
  name: string;
  path: string;
  parent_suite_id: string | null;
  children: SpecSuiteNode[];
  total_case_count: number;
  in_plan_count: number;
}

export interface SpecTreeData {
  project: { id: string; name: string; prefix: string; settings: { allow_draft_plan_linking: boolean } };
  suites: SpecSuiteNode[];
  cases: SpecCaseGridItem[];
}

export interface SpecCaseDetail {
  test_case: { id: string; external_id: string; title: string; priority: string; execution_type: string };
  version: {
    id: string;
    version_number: number;
    status: string;
    summary: string | null;
    preconditions: string | null;
    steps: Step[];
  };
}

// GET /api/v1/cases/:id/versions: every version, newest first, for the version menu.
export interface CaseVersion {
  id: string;
  version_number: number;
  status: string;
  summary: string | null;
  preconditions: string | null;
  steps: Step[];
  author_name: string | null;
  reviewer_name: string | null;
  created_at: string;
}

export type CustomFieldType = "TEXT" | "NUMBER" | "CHECKBOX" | "DATE" | "SINGLE_SELECT" | "MULTI_SELECT";

export interface CustomFieldDefinition {
  id: string;
  entity_type: "TestCase" | "TestSuite";
  name: string;
  field_label: string;
  field_type: CustomFieldType;
  is_required: boolean;
  default_value: string | null;
  validation_regex: string | null;
  options: Array<{ option_label: string; option_value: string }>;
}

export interface CustomFieldValueEntry {
  definition: CustomFieldDefinition;
  value: unknown;
}

/** A file of evidence on a case's execution in a run (GET /runs/:runId/cases/:caseId/evidence). */
/** An issue linked to a case's execution in a run (GET /runs/:runId/cases/:caseId/issues). */
export interface IssueLinkItem {
  id: string;
  test_result_id: string;
  issue_key: string;
  url: string | null;
  tracker_kind: string | null;
  created_by: string;
  created_via: string;
  created_at: string;
  /** In a case's list: whether you may remove it. */
  can_delete?: boolean;
}

/** An issue linked to the case in another run ("Linked before"). */
export interface EarlierIssue {
  issue_key: string;
  url: string | null;
  test_run_id: string;
  run_name: string;
  created_at: string;
}

/** An issue as reports and results list it. */
export interface IssueBrief {
  key: string;
  url: string | null;
}

export interface EvidenceItem {
  id: string;
  test_case_id: string | null;
  test_result_id: string;
  kind: "image" | "video" | "log" | "trace";
  media_type: string;
  filename: string;
  description: string | null;
  size_bytes: number;
  uploaded_by: string;
  uploaded_by_id: string;
  uploaded_via: "UI" | "API" | "MCP";
  after_close: boolean;
  created_at: string;
  content_url: string;
  /** In a case's evidence list: whether you may delete it. */
  can_delete?: boolean;
}

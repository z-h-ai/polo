/**
 * Plan Types
 *
 * Defines the structure for plans and plan-related types.
 * Plans are used for structured task execution with user review.
 */

/**
 * The current state of a plan
 */
export type PlanState =
  | 'creating'    // Claude is generating the plan
  | 'refining'    // User is providing feedback, Claude is refining
  | 'ready'       // Plan is approved and ready to execute
  | 'executing'   // Plan is being executed
  | 'completed'   // Plan execution finished
  | 'cancelled';  // User cancelled the plan

/**
 * A single step in a plan
 */
export interface PlanStep {
  /** Unique identifier for this step */
  id: string;
  /** Human-readable description of what this step does */
  description: string;
  /** Current status of this step */
  status: 'pending' | 'in_progress' | 'completed' | 'skipped';
  /** Optional detailed implementation notes */
  details?: string;
  /** Files that will be modified in this step */
  files?: string[];
  /** Estimated complexity (for UI display) */
  complexity?: 'low' | 'medium' | 'high';
}

/**
 * A complete plan for a task
 */
export interface Plan {
  /** Unique identifier */
  id: string;
  /** Short title describing the plan */
  title: string;
  /** Current state of the plan */
  state: PlanState;
  /** Ordered list of steps to execute */
  steps: PlanStep[];
  /** Original user request that triggered this plan */
  context: string;
  /** Current refinement iteration (0 = initial, 1+ = after feedback) */
  refinementRound: number;
  /** Timestamp when plan was created */
  createdAt: number;
  /** Timestamp when plan was last modified */
  updatedAt: number;
  /** History of refinements for reference */
  refinementHistory?: PlanRefinementEntry[];
}

/**
 * A single refinement round entry
 */
export interface PlanRefinementEntry {
  /** Round number */
  round: number;
  /** Questions Claude asked */
  questions: string[];
  /** User's feedback/answers */
  feedback: string;
  /** Timestamp */
  timestamp: number;
}

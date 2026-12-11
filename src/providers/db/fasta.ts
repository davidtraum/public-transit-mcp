/**
 * Mapping for the DB FaSta (Station Facilities Status) API: elevators and escalators.
 * Schema: OpenAPI_Schemas/db/FaSta_-_Station_Facilities_Status-2.1.423.json
 */
import type { FacilityStatus } from "../../core/types";
import type { components } from "./generated/fasta-station-facilities-status";

type Schemas = components["schemas"];
export type FastaStation = Schemas["station"];
type FastaFacility = Schemas["facility"];

const TYPE_LABELS: Record<string, string> = {
  ELEVATOR: "Aufzug",
  ESCALATOR: "Rolltreppe",
};

export function mapFacility(f: FastaFacility): FacilityStatus {
  return {
    type: TYPE_LABELS[f.type] ?? f.type,
    ...(f.description ? { description: f.description } : {}),
    state: f.state,
    ...(f.stateExplanation ? { stateExplanation: f.stateExplanation } : {}),
    ...(f.operationalResumeDate ? { expectedBackInService: f.operationalResumeDate } : {}),
  };
}

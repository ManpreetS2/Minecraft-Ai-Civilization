import { ClaimBoard, ReservationBook } from "./claims.js";
import { createShelterProject, type SettlementProject } from "./projects.js";

export class SettlementRuntime {
  readonly claims: ClaimBoard;
  readonly reservations: ReservationBook;
  private readonly citizenRuntimes = new Map<string, SettlementRuntime>();

  constructor(claims = new ClaimBoard(), reservations = new ReservationBook()) {
    this.claims = claims;
    this.reservations = reservations;
  }

  forCitizen(citizenId: string): SettlementRuntime {
    let runtime = this.citizenRuntimes.get(citizenId);
    if (!runtime) {
      // Claims are shared so two citizens never take one site. Holds are not: a citizen's build
      // is paid from its own inventory, which another citizen's plan must not shrink.
      runtime = new SettlementRuntime(this.claims);
      this.citizenRuntimes.set(citizenId, runtime);
    }
    return runtime;
  }
  project?: SettlementProject;
  lastTransferAt = 0;

  ensureShelterProject(): SettlementProject {
    if (!this.project || this.project.status === "FAILED") {
      this.project = createShelterProject();
    }
    return this.project;
  }

  releaseCitizen(citizenId: string): void {
    this.claims.releaseOwner(citizenId);
    this.reservations.releaseOwner(citizenId);
  }
}

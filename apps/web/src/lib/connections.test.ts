import { describe, expect, it } from "vitest";
import { describeProjects } from "./connections";

describe("describeProjects", () => {
  it("names the projects a connection reaches", () => {
    expect(describeProjects({ projects: 2, projectNames: ["Site", "Blog"] })).toBe("Site, Blog");
  });

  it("counts projects deleted since the grant", () => {
    expect(describeProjects({ projects: 3, projectNames: ["Site"] })).toBe(
      "Site and 2 deleted projects",
    );
    expect(describeProjects({ projects: 1, projectNames: [] })).toBe("1 deleted project");
  });

  it("falls back to the count for grants made before names were recorded", () => {
    expect(describeProjects({ projects: 1, projectNames: null })).toBe("1 project");
    expect(describeProjects({ projects: null, projectNames: null })).toBeNull();
  });
});

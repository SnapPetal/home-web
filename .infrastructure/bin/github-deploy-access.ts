#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { CONFIG } from "../lib/config";
import {
  loadDocument,
  synthesizedRepos,
} from "../lib/github-deploy-access/catalog";
import { GithubOidcProviderStack } from "../lib/github-deploy-access/oidc-provider";
import { RepoDeployAccessStack } from "../lib/github-deploy-access/repo-deploy-access";

const app = new cdk.App();
const env = { account: CONFIG.account, region: CONFIG.region };

const provider = loadDocument("provider.json") as {
  confirmed?: boolean;
  url?: string;
  clientIds?: string[];
  thumbprints?: string[];
};
if (provider.confirmed) {
  new GithubOidcProviderStack(app, "github-oidc-provider-stack", {
    env,
    terminationProtection: true,
    url: provider.url ?? "",
    clientIds: provider.clientIds ?? [],
    thumbprints: provider.thumbprints ?? [],
  });
}

for (const repo of synthesizedRepos()) {
  new RepoDeployAccessStack(app, repo.stackName, {
    env,
    terminationProtection: true,
    repo,
  });
}

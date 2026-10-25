import {
  CfnOutput,
  RemovalPolicy,
  SecretValue,
  Stack,
  StackProps,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CONFIG } from "./config";
import { addWeeklyUbuntuPatch } from "./ssm-patch";
import { ssmActivationSecretName, ssmRegisterScriptBody } from "./ssm-hybrid";

/** CloudFormation stack name. The deploy workflow passes this name. */
export const SSM_STACK_NAME = "ssm-stack";

/**
 * Logical IDs are fixed. Renaming one replaces the secret, and a replacement
 * would drop the activation code stored by create-activations.sh.
 */
const ACTIVATION_LOGICAL_IDS: Record<
  (typeof CONFIG.ssm.hosts)[number],
  string
> = {
  "personal-web": "ActivationPersonalWeb",
  opencloud: "ActivationOpencloud",
  onlyoffice: "ActivationOnlyoffice",
  vaultwarden: "ActivationVaultwarden",
  mailcow: "ActivationMailcow",
  homeassistant: "ActivationHomeassistant",
};

/**
 * Standard-tier SSM hybrid registration for the Lightsail hosts.
 *
 * Lightsail instances are not EC2, so they cannot use an instance profile.
 * The role is what CreateActivation attaches. The activation code is shown
 * once by the API and is stored in Secrets Manager by
 * `.infrastructure/ssm/create-activations.sh`. This stack does not call
 * CreateActivation, so the code never enters the template.
 *
 * Do not change generateSecretString after a code has been stored.
 * CloudFormation generates a new secret value when those properties change.
 * Do not attach Session Manager policies and do not set the hybrid
 * activation tier to advanced.
 */
export class SsmStack extends Stack {
  public readonly hybridRole: iam.Role;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, {
      ...props,
      terminationProtection: true,
      description:
        "SSM hybrid registration and the Sunday Ubuntu 24.04 security patch window. No Session Manager.",
    });

    // Trust policy matches the hybrid service role in the SSM user guide:
    // ssm.amazonaws.com, with no extra conditions. AmazonSSMManagedInstanceCore
    // is the managed policy that role uses. It includes ssmmessages actions
    // the agent binary expects. Session Manager still requires the advanced
    // tier on a hybrid node, and this stack does not switch that tier.
    this.hybridRole = new iam.Role(this, "HybridServiceRole", {
      roleName: CONFIG.ssm.roleName,
      description:
        "SSM hybrid managed nodes on Lightsail. Standard tier. Run Command only.",
      assumedBy: new iam.ServicePrincipal("ssm.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "AmazonSSMManagedInstanceCore",
        ),
      ],
    });
    this.hybridRole.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const secretNames: string[] = [];
    for (const host of CONFIG.ssm.hosts) {
      const logicalId = ACTIVATION_LOGICAL_IDS[host];
      if (!logicalId) {
        throw new Error(
          `SSM activation secret is missing a logical ID for ${host}`,
        );
      }
      const secretName = ssmActivationSecretName(host);
      secretNames.push(secretName);
      const secret = new secretsmanager.Secret(this, logicalId, {
        secretName,
        description: `SSM hybrid activation for ${host}. Filled by create-activations.sh. Not in git. Standard tier.`,
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            activationId: "",
            activationCode: "",
            expiresAt: "",
            registrationLimit: String(CONFIG.ssm.registrationLimit),
          }),
          generateStringKey: "generatedUnused",
          excludePunctuation: true,
          passwordLength: 32,
        },
        removalPolicy: RemovalPolicy.RETAIN,
      });
      secret.node.addDependency(this.hybridRole);
    }

    // The script is not a credential. It is in the template so a new host
    // can copy it without inlining it into user data. Mailcow's launch
    // script is already at Lightsail's 16 KB cap.
    new secretsmanager.Secret(this, "RegisterScript", {
      secretName: CONFIG.ssm.registerScriptSecretName,
      description:
        "register-ssm-hybrid.sh for new Lightsail hosts. Not an activation code.",
      secretStringValue: SecretValue.unsafePlainText(ssmRegisterScriptBody()),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new CfnOutput(this, "HybridRoleArn", {
      value: this.hybridRole.roleArn,
      description:
        "Pass this role to CreateActivation. Standard tier only. Do not enable Session Manager.",
    });
    new CfnOutput(this, "HybridRoleName", {
      value: this.hybridRole.roleName,
    });
    new CfnOutput(this, "ActivationSecretNames", {
      value: secretNames.join(","),
      description:
        "Empty until create-activations.sh runs. The values are not stack outputs.",
    });
    new CfnOutput(this, "RegisterScriptSecretName", {
      value: CONFIG.ssm.registerScriptSecretName,
      description:
        "Holds the registration script, not an activation code. User data copies it.",
    });

    // New resources only. Do not change the activation secrets above:
    // a new generateSecretString drops the code create-activations.sh stored.
    addWeeklyUbuntuPatch(this);
  }
}

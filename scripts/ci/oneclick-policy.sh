#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# One-click CI, static leg: the policy check for the two "Launch Stack" templates (EDN-H10b, #8990;
# editions spec management:spec/features/beta-2027-01-31/editions-selfhost-h9-h11.md §2.3 D6).
#
#   scripts/ci/oneclick-policy.sh               # check deploy/oneclick/* and release-please-config.json
#   scripts/ci/oneclick-policy.sh --self-test   # mutate each asserted property; each must fail
#   scripts/ci/oneclick-policy.sh --aws F --azure F --release-please F   # check other copies
#
# cfn-lint and arm-ttk say whether a template is well formed. This says whether it is still the
# template the spec signed off, property by property (D1-D4):
#
#   D1  pinned: the version parameter's default is a release version carrying release-please's
#       marker (and release-please-config.json writes both files); the installer is fetched from tag
#       v<version> and run with REF=v<version> and ALETHIA_VERSION=<version>; nothing says `main`.
#   D2  AWS posture: no port 22 open to the world, no SSH rule unless a CIDR is given, KeyName
#       optional, IMDSv2 required, an encrypted gp3 root volume, t3.large by default, an instance role
#       holding only AmazonSSMManagedInstanceCore, a boot script that does not trace (`-x`).
#   D3  the AWS stack can fail: a CreationPolicy with a ResourceSignal of at most 30 minutes, answered
#       by cfn-signal for exactly that resource.
#   D4  the Azure mirror: a synchronous runCommands child whose failure fails the deployment, no port
#       22 rule by default and never from the internet, Standard_D2s_v5 by default, no tracing.
#   D5  the origin: with no domain, both boot scripts give the installer the public IP the template
#       allocates as DOMAIN, so the instance origin is https://<ip> with a Let's Encrypt IP-address
#       certificate, and the URL output says so. Without it the installer kept .env.example's
#       http://localhost:3000 origin, which the MCP discovery documents advertise (one-click AWS run
#       50351792875, #9289); and an http:// origin off loopback cannot carry MCP at all.
#
# The self-test is the reason a green result means something: a matcher that silently stopped
# matching would pass every template, so each assertion is proved to fire on a copy with exactly that
# property broken. Python because the templates are structured documents (CloudFormation YAML with
# its short-form tags, ARM JSON); PyYAML comes with cfn-lint, which the static workflow installs.
# PYTHON overrides the interpreter.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PY="${PYTHON:-python3}"

exec "$PY" - "$ROOT" "$@" <<'PY'
import json
import os
import re
import sys
import tempfile

import yaml

ROOT = sys.argv[1]
ARGS = sys.argv[2:]

SEMVER = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$")
INSTALLER = "raw.githubusercontent.com/alethialabs-io/alethialabs/v$VERSION/deploy/install.sh"
OPEN_V4 = {"0.0.0.0/0"}
OPEN_V6 = {"::/0"}
AZ_OPEN = {"*", "0.0.0.0/0", "internet", "any", "::/0"}
# D5: the run command's script is the pinned head, then PUBLIC_IP from the template's own public IP
# resource (reference() is not allowed in variables, so it is bound here), then the body.
AZ_PIP_ADDRESS = "reference(resourceId('Microsoft.Network/publicIPAddresses', concat(variables('prefix'), '-pip')), '2024-05-01').ipAddress"
AZ_RUN_SCRIPT = "[concat(variables('installScript'), 'PUBLIC_IP=\"', " + AZ_PIP_ADDRESS + ", '\"\n', variables('installScriptBody'))]"


class CfnLoader(yaml.SafeLoader):
    """A YAML loader that reads CloudFormation's short-form tags as their long form."""


def _cfn_tag(loader, suffix, node):
    """Turn `!Ref X` into {"Ref": X} and `!Sub ...` into {"Fn::Sub": ...}."""
    if isinstance(node, yaml.ScalarNode):
        value = loader.construct_scalar(node)
    elif isinstance(node, yaml.SequenceNode):
        value = loader.construct_sequence(node, deep=True)
    else:
        value = loader.construct_mapping(node, deep=True)
    if suffix == "Ref":
        return {"Ref": value}
    if suffix == "GetAtt" and isinstance(value, str):
        value = value.split(".", 1)
    return {"Fn::" + suffix: value}


CfnLoader.add_multi_constructor("!", _cfn_tag)


class Report:
    """Collects failures, each under a stable id the self-test names."""

    def __init__(self):
        self.failures = []

    def check(self, cid, ok, message):
        """Record `message` under `cid` when `ok` is false."""
        if not ok:
            self.failures.append((cid, message))


def if_branches(value):
    """Every value a Fn::If can resolve to (both branches), or the value itself."""
    if isinstance(value, dict) and "Fn::If" in value:
        _, a, b = value["Fn::If"]
        return if_branches(a) + if_branches(b)
    if isinstance(value, dict) and value.get("Ref") == "AWS::NoValue":
        return []
    return [value]


def covers_22(rule):
    """True when an AWS ingress rule admits TCP port 22."""
    proto = str(rule.get("IpProtocol", ""))
    if proto in ("-1", "all"):
        return True
    if proto not in ("tcp", "6"):
        return False
    lo, hi = rule.get("FromPort"), rule.get("ToPort")
    try:
        return int(lo) <= 22 <= int(hi)
    except (TypeError, ValueError):
        return True  # an expression we cannot read: treat it as reaching 22


def user_data_script(instance):
    """The literal boot script of an AWS::EC2::Instance (the Fn::Sub template string)."""
    ud = instance.get("Properties", {}).get("UserData", {})
    ud = ud.get("Fn::Base64", ud) if isinstance(ud, dict) else ud
    if isinstance(ud, dict) and "Fn::Sub" in ud:
        sub = ud["Fn::Sub"]
        return sub[0] if isinstance(sub, list) else sub
    return ud if isinstance(ud, str) else ""


def check_script(r, prefix, script, version_line):
    """D1 and the no-trace rule, shared by both boot scripts."""
    r.check(prefix + "-version-bound", version_line in script,
            f"the boot script does not bind VERSION from the version parameter ({version_line!r})")
    r.check(prefix + "-installer-at-tag", INSTALLER in script,
            f"the boot script does not fetch the installer from tag v$VERSION ({INSTALLER})")
    r.check(prefix + "-ref-tag", 'REF="v$VERSION"' in script,
            'the installer is not run with REF="v$VERSION"')
    r.check(prefix + "-images-pinned", 'ALETHIA_VERSION="$VERSION"' in script,
            'the installer is not run with ALETHIA_VERSION="$VERSION"')
    r.check(prefix + "-no-main", not re.search(r"/main/|REF=\"?main\b|ALETHIA_VERSION=\"?latest\b", script),
            "the boot script names `main` or `latest`: it must install exactly the pinned release")
    r.check(prefix + "-ip-as-domain", '[ -n "$INSTALL_DOMAIN" ] || INSTALL_DOMAIN="$PUBLIC_IP"' in script
            and ' DOMAIN="$INSTALL_DOMAIN" ACME_EMAIL=' in script,
            "with no domain, the installer must be given the public IP as DOMAIN"
            " (INSTALL_DOMAIN falls back to $PUBLIC_IP), or the origin stays http://localhost:3000")
    traced = re.search(r"^\s*set\s+-[A-Za-z]*x|^\s*set\s+-o\s+xtrace|^#!.*\s-[A-Za-z]*x", script, re.M)
    r.check(prefix + "-no-trace", not traced,
            "the boot script turns on shell tracing (-x), which copies the run into the instance log")


def check_aws(r, path):
    """D1-D3 on the CloudFormation template."""
    text = open(path, encoding="utf-8").read()
    doc = yaml.load(text, Loader=CfnLoader)
    params = doc.get("Parameters", {})
    res = doc.get("Resources", {})
    by_type = lambda t: {k: v for k, v in res.items() if v.get("Type") == t}

    version = params.get("AlethiaVersion", {})
    default = str(version.get("Default", ""))
    r.check("aws-version-param", bool(SEMVER.match(default)),
            f"AlethiaVersion's default {default!r} is not a release version")
    r.check("aws-version-marker",
            re.search(r'^\s*Default:\s*"?' + re.escape(default) + r'"?\s*#\s*x-release-please-version\s*$', text, re.M) is not None,
            "AlethiaVersion's default line has lost its `# x-release-please-version` marker")

    instances = by_type("AWS::EC2::Instance")
    r.check("aws-instance", len(instances) == 1, f"expected one AWS::EC2::Instance, found {len(instances)}")
    script = "".join(user_data_script(i) for i in instances.values())
    check_script(r, "aws", script, "VERSION='${AlethiaVersion}'")
    r.check("aws-public-ip-bound", "PUBLIC_IP='${EIP}'" in script,
            "the boot script does not bind PUBLIC_IP from the stack's Elastic IP (PUBLIC_IP='${EIP}')")
    url = doc.get("Outputs", {}).get("URL", {}).get("Value")
    r.check("aws-url-https", "http://" not in json.dumps(url) and "https://${EIP}" in json.dumps(url),
            "the URL output must be https://${EIP} with no domain (the installer serves HTTPS on the IP)")

    # D2: ingress.
    rules = []
    for sg in by_type("AWS::EC2::SecurityGroup").values():
        for rule in sg.get("Properties", {}).get("SecurityGroupIngress", []) or []:
            rules.extend(if_branches(rule))
    for ing in by_type("AWS::EC2::SecurityGroupIngress").values():
        rules.append(ing.get("Properties", {}))
    for rule in rules:
        if not isinstance(rule, dict) or not covers_22(rule):
            continue
        r.check("aws-no-open-ssh",
                str(rule.get("CidrIp")) not in OPEN_V4 and str(rule.get("CidrIpv6")) not in OPEN_V6,
                f"an ingress rule opens port 22 to the internet: {rule}")
        r.check("aws-ssh-from-param", rule.get("CidrIp") == {"Ref": "AllowedSshCidr"},
                f"a port 22 rule takes its source from something other than AllowedSshCidr: {rule}")
    r.check("aws-ssh-cidr-empty", params.get("AllowedSshCidr", {}).get("Default", None) == "",
            "AllowedSshCidr must default to empty (no SSH rule)")
    r.check("aws-keyname-optional", params.get("KeyName", {}).get("Default", None) == "",
            "KeyName must be optional (default empty): admin access is SSM Session Manager")
    r.check("aws-instance-type", params.get("InstanceType", {}).get("Default") == "t3.large",
            "InstanceType must default to t3.large (8 GiB)")

    # D2: IMDSv2 and the encrypted root volume, through the launch template every instance uses.
    lts = by_type("AWS::EC2::LaunchTemplate")
    for name, inst in instances.items():
        props = inst.get("Properties", {})
        lt_ref = props.get("LaunchTemplate", {}).get("LaunchTemplateId", {})
        lt_name = lt_ref.get("Ref") if isinstance(lt_ref, dict) else None
        lt = lts.get(lt_name, {}).get("Properties", {}).get("LaunchTemplateData", {})
        r.check("aws-imdsv2", lt.get("MetadataOptions", {}).get("HttpTokens") == "required",
                f"{name} does not require IMDSv2 (its launch template's MetadataOptions.HttpTokens)")
        bdms = lt.get("BlockDeviceMappings", []) + props.get("BlockDeviceMappings", [])
        r.check("aws-encrypted-root", bool(bdms) and all(
            b.get("Ebs", {}).get("Encrypted") is True and b.get("Ebs", {}).get("VolumeType") == "gp3" for b in bdms),
            f"{name}'s block devices are not all encrypted gp3")

    roles = by_type("AWS::IAM::Role")
    for name, role in roles.items():
        props = role.get("Properties", {})
        arns = props.get("ManagedPolicyArns", [])
        ok = not props.get("Policies") and len(arns) == 1 and json.dumps(arns[0]).endswith('policy/AmazonSSMManagedInstanceCore"}')
        r.check("aws-role-ssm-only", ok, f"{name} must hold only AmazonSSMManagedInstanceCore")

    # D3: the stack can fail.
    signalled = {k: v["CreationPolicy"]["ResourceSignal"] for k, v in res.items()
                 if isinstance(v.get("CreationPolicy"), dict) and "ResourceSignal" in v["CreationPolicy"]}
    r.check("aws-creation-policy", len(signalled) == 1, "no resource holds a CreationPolicy with a ResourceSignal")
    for name, sig in signalled.items():
        m = re.fullmatch(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", str(sig.get("Timeout", "")))
        secs = (int(m.group(1) or 0) * 3600 + int(m.group(2) or 0) * 60 + int(m.group(3) or 0)) if m else 0
        r.check("aws-signal-timeout", 0 < secs <= 1800, f"{name}'s ResourceSignal timeout must be at most PT30M")
        r.check("aws-cfn-signal", re.search(r"cfn-signal|CFN_SIGNAL", script) is not None
                and re.search(r"--resource\s+" + re.escape(name) + r"\b", script) is not None,
                f"the boot script does not answer {name} with cfn-signal --resource {name}")


def az_ports(rule):
    """The destination ports of an NSG rule, as written."""
    p = rule.get("properties", {})
    ports = list(p.get("destinationPortRanges", []) or [])
    if p.get("destinationPortRange"):
        ports.append(p["destinationPortRange"])
    return [str(x) for x in ports]


def az_covers_22(rule):
    """True when an NSG rule admits port 22."""
    for port in az_ports(rule):
        if port == "*" or port == "22":
            return True
        m = re.fullmatch(r"(\d+)-(\d+)", port)
        if m and int(m.group(1)) <= 22 <= int(m.group(2)):
            return True
    return False


def az_sources(rule):
    """The source prefixes of an NSG rule, lower-cased."""
    p = rule.get("properties", {})
    srcs = list(p.get("sourceAddressPrefixes", []) or [])
    if p.get("sourceAddressPrefix") is not None:
        srcs.append(p["sourceAddressPrefix"])
    return [str(s).lower() for s in srcs]


def check_azure(r, path):
    """D1, D2 and D4 on the ARM template."""
    doc = json.load(open(path, encoding="utf-8"))
    params = doc.get("parameters", {})
    variables = doc.get("variables", {})
    resources = doc.get("resources", [])

    default = str(params.get("alethiaVersion", {}).get("defaultValue", ""))
    r.check("az-version-param", bool(SEMVER.match(default)),
            f"alethiaVersion's default {default!r} is not a release version")
    body = str(variables.get("installScriptBody", ""))
    head = str(variables.get("installScript", ""))
    r.check("az-version-wired", "base64(parameters('alethiaVersion'))" in head,
            "installScript does not bind VERSION from the alethiaVersion parameter")
    url = str(doc.get("outputs", {}).get("url", {}).get("value", ""))
    r.check("az-url-https", "http://" not in url and "concat('https://', reference(" in url,
            "the url output must be https://<public IP> with no domain (the installer serves HTTPS on the IP)")
    check_script(r, "az", body, "")

    r.check("az-ssh-cidr-empty", params.get("allowedSshCidr", {}).get("defaultValue", None) == "",
            "allowedSshCidr must default to empty (no port 22 rule)")
    r.check("az-vm-size", params.get("vmSize", {}).get("defaultValue") == "Standard_D2s_v5",
            "vmSize must default to Standard_D2s_v5 (8 GiB)")

    for vname, rules in variables.items():
        if not isinstance(rules, list):
            continue
        for rule in rules:
            if not isinstance(rule, dict) or "properties" not in rule:
                continue
            p = rule["properties"]
            if str(p.get("direction", "")).lower() != "inbound" or str(p.get("access", "")).lower() != "allow":
                continue
            if not az_covers_22(rule):
                continue
            r.check("az-no-open-ssh", not (set(az_sources(rule)) & AZ_OPEN),
                    f"rule {rule.get('name')} in variables.{vname} opens port 22 to the internet")
            r.check("az-ssh-from-param", az_sources(rule) == ["[parameters('allowedsshcidr')]"],
                    f"rule {rule.get('name')} in variables.{vname} takes port 22's source from something other than allowedSshCidr")

    nsgs = [x for x in resources if x.get("type") == "Microsoft.Network/networkSecurityGroups"]
    r.check("az-nsg", len(nsgs) == 1, f"expected one network security group, found {len(nsgs)}")
    for nsg in nsgs:
        expr = nsg.get("properties", {}).get("securityRules")
        m = re.match(r"^\[if\(empty\(parameters\('allowedSshCidr'\)\),\s*variables\('(\w+)'\),", expr) if isinstance(expr, str) else None
        default_rules = variables.get(m.group(1), []) if m else None
        r.check("az-no-ssh-by-default", default_rules is not None and not any(
            isinstance(x, dict) and az_covers_22(x) for x in default_rules),
            "the NSG's rules with allowedSshCidr empty must be a fixed rule list with no port 22 rule")

    rcs = [x for x in resources if x.get("type") == "Microsoft.Compute/virtualMachines/runCommands"]
    r.check("az-run-command", len(rcs) == 1, f"expected one virtualMachines/runCommands resource, found {len(rcs)}")
    for rc in rcs:
        p = rc.get("properties", {})
        r.check("az-run-command-sync", p.get("asyncExecution") is False,
                "the runCommands resource must run synchronously (asyncExecution false)")
        r.check("az-run-command-fails", p.get("treatFailureAsDeploymentFailure") is True,
                "the runCommands resource must fail the deployment when it fails (treatFailureAsDeploymentFailure)")
        r.check("az-run-command-script", p.get("source", {}).get("script") == AZ_RUN_SCRIPT,
                "the runCommands resource must run variables('installScript'), then PUBLIC_IP from the"
                " template's public IP, then variables('installScriptBody')")


def check_release_please(r, path):
    """D1: release-please writes the version default of both templates."""
    cfg = json.load(open(path, encoding="utf-8"))
    entries = []
    for pkg in cfg.get("packages", {}).values():
        entries.extend(e for e in pkg.get("extra-files", []) if isinstance(e, dict))
    r.check("rp-aws", any(e.get("path", "").endswith("oneclick/aws-cloudformation.yaml") and e.get("type") == "generic" for e in entries),
            "release-please-config.json does not write oneclick/aws-cloudformation.yaml (generic extra-file)")
    r.check("rp-azure", any(e.get("path", "").endswith("oneclick/azure-arm.json")
                            and e.get("jsonpath") == "$.parameters.alethiaVersion.defaultValue" for e in entries),
            "release-please-config.json does not write oneclick/azure-arm.json's alethiaVersion default")


def run_policy(aws, azure, rp):
    """Run every check; return the list of (id, message) failures."""
    r = Report()
    check_aws(r, aws)
    check_azure(r, azure)
    check_release_please(r, rp)
    return r.failures


# ---- the self-test: one mutation per asserted property, each must fail under its own id ----

def text_sub(old, new):
    """A mutation that replaces one exact, unique piece of template text."""
    def apply(text):
        if text.count(old) != 1:
            raise SystemExit(f"self-test is stale: {old!r} occurs {text.count(old)} times in the template")
        return text.replace(old, new)
    return apply


def json_edit(fn):
    """A mutation that edits the parsed ARM template."""
    def apply(text):
        doc = json.loads(text)
        fn(doc)
        return json.dumps(doc, indent=2)
    return apply


def az_res(doc, rtype):
    """The first resource of a type in an ARM template."""
    return next(x for x in doc["resources"] if x["type"] == rtype)


def az_drop(doc, rtype):
    """Remove every resource of a type."""
    doc["resources"] = [x for x in doc["resources"] if x["type"] != rtype]


AWS_MUTATIONS = [
    ("aws-version-marker", text_sub("# x-release-please-version", "")),
    ("aws-version-param", lambda t: re.sub(r'Default: "[^"]+" # x-release-please-version', 'Default: "latest" # x-release-please-version', t, count=1)),
    ("aws-installer-at-tag", text_sub("alethialabs/v$VERSION/deploy/install.sh", "alethialabs/HEAD/deploy/install.sh")),
    ("aws-no-main", text_sub("alethialabs/v$VERSION/deploy/install.sh", "alethialabs/v$VERSION/deploy/install.sh?main=/main/")),
    ("aws-ref-tag", text_sub('REF="v$VERSION"', 'REF="$VERSION"')),
    ("aws-images-pinned", text_sub('ALETHIA_VERSION="$VERSION"', 'ALETHIA_VERSION="$DEFAULT"')),
    ("aws-version-bound", text_sub("VERSION='${AlethiaVersion}'", "VERSION='1.0.0'")),
    ("aws-no-trace", text_sub("set -euo pipefail", "set -euxo pipefail")),
    ("aws-no-open-ssh", text_sub("CidrIp: !Ref AllowedSshCidr", "CidrIp: 0.0.0.0/0")),
    ("aws-ssh-from-param", text_sub("CidrIp: !Ref AllowedSshCidr", "CidrIp: 10.0.0.0/8")),
    ("aws-no-open-ssh", text_sub("{ IpProtocol: tcp, FromPort: 80, ToPort: 80, CidrIp: 0.0.0.0/0 }",
                                 "{ IpProtocol: tcp, FromPort: 22, ToPort: 80, CidrIp: 0.0.0.0/0 }")),
    ("aws-ssh-cidr-empty", text_sub('no SSH rule at all.\n    Default: ""', 'no SSH rule at all.\n    Default: "203.0.113.7/32"')),
    ("aws-keyname-optional", text_sub('Session Manager.\n    Default: ""', "Session Manager.")),
    ("aws-instance-type", text_sub("Default: t3.large", "Default: t3.xlarge")),
    ("aws-imdsv2", text_sub("HttpTokens: required", "HttpTokens: optional")),
    ("aws-encrypted-root", text_sub("Encrypted: true", "Encrypted: false")),
    ("aws-encrypted-root", text_sub("VolumeType: gp3", "VolumeType: gp2")),
    ("aws-role-ssm-only", text_sub("policy/AmazonSSMManagedInstanceCore", "policy/AdministratorAccess")),
    ("aws-creation-policy", text_sub("    CreationPolicy:\n      ResourceSignal:\n        Count: 1\n        Timeout: PT30M\n", "")),
    ("aws-signal-timeout", text_sub("Timeout: PT30M", "Timeout: PT2H")),
    ("aws-cfn-signal", text_sub("--resource BootComplete", "--resource Instance")),
    ("aws-public-ip-bound", text_sub("PUBLIC_IP='${EIP}'", "PUBLIC_IP=127.0.0.1")),
    ("aws-ip-as-domain", text_sub('DOMAIN="$INSTALL_DOMAIN" ACME_EMAIL', 'DOMAIN="$DOMAIN" ACME_EMAIL')),
    ("aws-ip-as-domain", text_sub('[ -n "$INSTALL_DOMAIN" ] || INSTALL_DOMAIN="$PUBLIC_IP"', ":")),
    ("aws-url-https", text_sub('!Sub "https://${EIP}"', '!Sub "http://${EIP}"')),
]

AZURE_MUTATIONS = [
    ("az-version-param", json_edit(lambda d: d["parameters"]["alethiaVersion"].update(defaultValue="latest"))),
    ("az-version-wired", json_edit(lambda d: d["variables"].update(
        installScript=d["variables"]["installScript"].replace("base64(parameters('alethiaVersion'))", "base64('1.0.0')")))),
    ("az-installer-at-tag", json_edit(lambda d: d["variables"].update(
        installScriptBody=d["variables"]["installScriptBody"].replace("alethialabs/v$VERSION/deploy", "alethialabs/HEAD/deploy")))),
    ("az-no-main", json_edit(lambda d: d["variables"].update(
        installScriptBody=d["variables"]["installScriptBody"].replace('REF="v$VERSION"', 'REF="v$VERSION" REF=main')))),
    ("az-ref-tag", json_edit(lambda d: d["variables"].update(
        installScriptBody=d["variables"]["installScriptBody"].replace('REF="v$VERSION"', 'REF="$VERSION"')))),
    ("az-images-pinned", json_edit(lambda d: d["variables"].update(
        installScriptBody=d["variables"]["installScriptBody"].replace('ALETHIA_VERSION="$VERSION"', 'ALETHIA_VERSION="x"')))),
    ("az-no-trace", json_edit(lambda d: d["variables"].update(
        installScriptBody=d["variables"]["installScriptBody"].replace("\nset -eu\n", "\nset -eux\n")))),
    ("az-ssh-cidr-empty", json_edit(lambda d: d["parameters"]["allowedSshCidr"].update(defaultValue="203.0.113.7/32"))),
    ("az-vm-size", json_edit(lambda d: d["parameters"]["vmSize"].update(defaultValue="Standard_D4s_v5"))),
    ("az-no-open-ssh", json_edit(lambda d: d["variables"]["sshRules"][0]["properties"].update(sourceAddressPrefix="*"))),
    ("az-ssh-from-param", json_edit(lambda d: d["variables"]["sshRules"][0]["properties"].update(sourceAddressPrefix="10.0.0.0/8"))),
    ("az-no-open-ssh", json_edit(lambda d: d["variables"]["webRules"][0]["properties"]["destinationPortRanges"].append("22"))),
    ("az-no-ssh-by-default", json_edit(lambda d: az_res(d, "Microsoft.Network/networkSecurityGroups")["properties"].update(
        securityRules="[concat(variables('sshRules'), variables('webRules'))]"))),
    ("az-run-command", json_edit(lambda d: az_drop(d, "Microsoft.Compute/virtualMachines/runCommands"))),
    ("az-run-command-sync", json_edit(lambda d: az_res(d, "Microsoft.Compute/virtualMachines/runCommands")["properties"].update(asyncExecution=True))),
    ("az-run-command-fails", json_edit(lambda d: az_res(d, "Microsoft.Compute/virtualMachines/runCommands")["properties"].update(
        treatFailureAsDeploymentFailure=False))),
    ("az-run-command-script", json_edit(lambda d: az_res(d, "Microsoft.Compute/virtualMachines/runCommands")["properties"].update(
        source={"script": "echo ok"}))),
    ("az-run-command-script", json_edit(lambda d: az_res(d, "Microsoft.Compute/virtualMachines/runCommands")["properties"].update(
        source={"script": AZ_RUN_SCRIPT.replace(AZ_PIP_ADDRESS, "'127.0.0.1'")}))),
    ("az-ip-as-domain", json_edit(lambda d: d["variables"].update(
        installScriptBody=d["variables"]["installScriptBody"].replace('DOMAIN="$INSTALL_DOMAIN" ACME_EMAIL', 'DOMAIN="$DOMAIN" ACME_EMAIL')))),
    ("az-ip-as-domain", json_edit(lambda d: d["variables"].update(
        installScriptBody=d["variables"]["installScriptBody"].replace('[ -n "$INSTALL_DOMAIN" ] || INSTALL_DOMAIN="$PUBLIC_IP"', ":")))),
    ("az-url-https", json_edit(lambda d: d["outputs"]["url"].update(
        value=d["outputs"]["url"]["value"].replace("concat('https://', reference(", "concat('http://', reference(")))),
]


def rp_drop(suffix):
    """A mutation that removes one template's release-please extra-files entry."""
    def apply(text):
        cfg = json.loads(text)
        for pkg in cfg.get("packages", {}).values():
            if "extra-files" in pkg:
                pkg["extra-files"] = [e for e in pkg["extra-files"] if not (isinstance(e, dict) and e.get("path", "").endswith(suffix))]
        return json.dumps(cfg, indent=2)
    return apply


RP_MUTATIONS = [
    ("rp-aws", rp_drop("oneclick/aws-cloudformation.yaml")),
    ("rp-azure", rp_drop("oneclick/azure-arm.json")),
]


def self_test(aws, azure, rp):
    """Prove the policy passes the real files and fails every mutated copy under the mutation's id."""
    base = run_policy(aws, azure, rp)
    if base:
        for cid, msg in base:
            print(f"  ✗ [{cid}] {msg}")
        print("self-test: the unmutated templates fail the policy, so no mutation result means anything")
        return 1
    bad = 0
    with tempfile.TemporaryDirectory() as tmp:
        for target, muts in (("aws", AWS_MUTATIONS), ("azure", AZURE_MUTATIONS), ("rp", RP_MUTATIONS)):
            src = {"aws": aws, "azure": azure, "rp": rp}[target]
            for i, (cid, mutate) in enumerate(muts):
                mutated = os.path.join(tmp, f"{target}-{i}{os.path.splitext(src)[1]}")
                with open(mutated, "w", encoding="utf-8") as f:
                    f.write(mutate(open(src, encoding="utf-8").read()))
                paths = {"aws": aws, "azure": azure, "rp": rp}
                paths[target] = mutated
                ids = {c for c, _ in run_policy(paths["aws"], paths["azure"], paths["rp"])}
                if cid in ids:
                    print(f"  ✓ {target} mutation {i} fails as [{cid}]")
                else:
                    bad += 1
                    print(f"  ✗ {target} mutation {i} was NOT caught as [{cid}] (got: {sorted(ids) or 'a pass'})")
    total = len(AWS_MUTATIONS) + len(AZURE_MUTATIONS) + len(RP_MUTATIONS)
    print(f"self-test: {total - bad}/{total} mutations caught")
    return 1 if bad else 0


def main():
    """Parse arguments and run the policy or its self-test."""
    aws = os.path.join(ROOT, "deploy/oneclick/aws-cloudformation.yaml")
    azure = os.path.join(ROOT, "deploy/oneclick/azure-arm.json")
    rp = os.path.join(ROOT, "release-please-config.json")
    selftest = False
    args = list(ARGS)
    while args:
        a = args.pop(0)
        if a == "--self-test":
            selftest = True
        elif a == "--aws":
            aws = args.pop(0)
        elif a == "--azure":
            azure = args.pop(0)
        elif a == "--release-please":
            rp = args.pop(0)
        else:
            print(f"usage: oneclick-policy.sh [--self-test] [--aws F] [--azure F] [--release-please F] (got {a})", file=sys.stderr)
            return 64
    if selftest:
        return self_test(aws, azure, rp)
    failures = run_policy(aws, azure, rp)
    for cid, msg in failures:
        print(f"✗ [{cid}] {msg}")
    if failures:
        print(f"one-click policy: {len(failures)} failure(s)")
        return 1
    print("✓ one-click policy: both templates hold D1-D5 (pinned, hardened, able to fail, a public HTTPS origin)")
    return 0


sys.exit(main())
PY

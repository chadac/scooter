# The contribs this repo's own builds and renders ship. It lives outside contrib/
# because that directory is vendored wholesale into every workspace image, and this
# is a property of this repo rather than the vended template. `contribs.<name>.enable`
# defaults false, so the build-time consumers (the python packages, the workspace
# image, the UI manifest) read this.
{
  contribs = {
    airflow.enable = true;
    airtable.enable = true;
    ask-user.enable = true;
    # Ships Jira (contribs.jira) too; a deployment adds the OAuth app.
    atlassian.enable = true;
    aws.enable = true;
    brave.enable = true;
    code-server.enable = true;
    commits.enable = true;
    databricks.enable = true;
    datadog.enable = true;
    docker.enable = true;
    duckduckgo.enable = true;
    files.enable = true;
    gcp.enable = true;
    github.enable = true;
    # Builds the linked-account table and Settings tab; a deployment adds the OAuth client.
    github.userAuth.enable = true;
    gitlab.enable = true;
    gitlab.userAuth.enable = true;
    google.enable = true;
    grafana.enable = true;
    handoff.enable = true;
    imagegen = {
      enable = true;
      backends.bedrock.enable = true;
    };
    jenkins.enable = true;
    k8s.enable = true;
    kagi.enable = true;
    kanban.enable = true;
    marimo.enable = true;
    mcpservers.enable = true;
    otterwiki.enable = true;
    personalization.enable = true;
    shares.enable = true;
    skills.enable = true;
    slack.enable = true;
    snowflake.enable = true;
    spinnaker.enable = true;
    selfconfig.enable = true;
    settings.enable = true;
    ssh.enable = true;
    tour.enable = true;
    apikeys.enable = true;
    web-review.enable = true;
    # echo ships nowhere; CI builds it via withModules.
  };
}

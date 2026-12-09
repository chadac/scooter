"""jenkins settings, read from the broker's JENKINS_* env."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings


class JenkinsSettings(ScooterBaseSettings):
    jenkins_url: str = ""
    jenkins_allow_writes: bool = False
    jenkins_session_file: str = "/var/run/scooter/jenkins/cookie"

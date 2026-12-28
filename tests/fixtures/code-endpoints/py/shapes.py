import httpx
import requests


def keyword():
    return requests.get(url="/api/accounts/7")


def positional():
    return requests.request("POST", "/api/accounts")


def keywords():
    return httpx.request(method="POST", url="/api/accounts/search")


def mixed():
    return httpx.request("PATCH", url="https://users.internal/users/7")


def chosen(method):
    return requests.request(method, "/api/accounts")


def given(requests):
    return requests.get("/api/accounts/7")


def spread(options):
    return requests.request(url="/api/accounts", **options)

from fastapi import FastAPI
from store import load

app = FastAPI()


@app.get("/users/{id}")
def get_user(id):
    return load(id)


@app.post("/users")
def add_user(body):
    return save_user(body)


def save_user(body):
    return load(body)


def _dead(service):
    return save_user(service.save())
